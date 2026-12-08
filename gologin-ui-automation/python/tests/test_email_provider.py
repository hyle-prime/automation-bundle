from __future__ import annotations

import json
import random
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

from chatgpt_registration.email_provider import (
    OtpGmailProvider,
    OtpTimeoutError,
    ProviderConfigurationError,
    ProviderError,
    TransportResponse,
)
from chatgpt_registration.models import EmailLease


def response(status: int, payload: object, headers: dict[str, str] | None = None) -> TransportResponse:
    return TransportResponse(
        status=status,
        headers={key.lower(): value for key, value in (headers or {}).items()},
        body=json.dumps(payload).encode("utf-8"),
    )


class FakeTransport:
    def __init__(self, outcomes: list[TransportResponse | Exception]) -> None:
        self.outcomes = outcomes
        self.calls: list[dict[str, object]] = []

    async def request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str],
        body: bytes | None,
        timeout_seconds: float,
    ) -> TransportResponse:
        self.calls.append(
            {
                "method": method,
                "url": url,
                "headers": dict(headers),
                "body": body,
                "timeout": timeout_seconds,
            }
        )
        if not self.outcomes:
            raise AssertionError("Fake transport has no response left.")
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


class OtpGmailProviderTests(unittest.IsolatedAsyncioTestCase):
    def provider(self, transport: FakeTransport) -> OtpGmailProvider:
        return OtpGmailProvider(
            "test-api-key",
            transport=transport,
            poll_min_seconds=0,
            poll_max_seconds=0,
            random_source=random.Random(1),
        )

    async def test_service_code_must_exist_exactly_once(self) -> None:
        transport = FakeTransport(
            [response(200, {"data": [{"code": "openai", "name": "OpenAI"}]})]
        )
        selected = await self.provider(transport).assert_service_supported("openai")
        self.assertEqual(selected["code"], "openai")

        missing_transport = FakeTransport(
            [response(200, {"data": [{"code": "other", "name": "Other"}]})]
        )
        with self.assertRaises(ProviderConfigurationError) as raised:
            await self.provider(missing_transport).assert_service_supported("openai")
        self.assertEqual(raised.exception.code, "EMAIL_PROVIDER_BLOCKER")

        unavailable_transport = FakeTransport(
            [response(200, {"data": [{"code": "openai", "available": False}]})]
        )
        with self.assertRaises(ProviderConfigurationError) as unavailable:
            await self.provider(unavailable_transport).assert_service_supported("openai")
        self.assertEqual(unavailable.exception.code, "EMAIL_PROVIDER_BLOCKER")

    async def test_create_order_reuses_one_idempotency_key_after_timeout(self) -> None:
        transient = ProviderError(
            "timeout",
            code="PROVIDER_NETWORK_ERROR",
            retryable=True,
            retry_after_seconds=0,
        )
        transport = FakeTransport(
            [
                transient,
                response(
                    200,
                    {
                        "orderId": "order-1",
                        "email": "a@example.com",
                        "status": "waiting_code",
                        "otp": [],
                        "createdAt": "2026-08-31T00:00:00Z",
                    },
                ),
            ]
        )
        lease = await self.provider(transport).create_email(
            service_code="openai",
            run_id="run-1",
            idempotency_key="fixed-idempotency-key",
        )
        keys = [str(call["headers"]["Idempotency-Key"]) for call in transport.calls]
        self.assertEqual(keys, ["fixed-idempotency-key", "fixed-idempotency-key"])
        self.assertEqual(lease.order_id, "order-1")

    async def test_create_order_accepts_single_quantity_response_array(self) -> None:
        transport = FakeTransport(
            [
                response(
                    200,
                    {
                        "data": [
                            {
                                "orderId": "order-1",
                                "email": "a@example.com",
                                "status": "waiting_code",
                                "otp": [],
                                "createdAt": "2026-08-31T00:00:00Z",
                            }
                        ]
                    },
                )
            ]
        )
        lease = await self.provider(transport).create_email(
            service_code="openai",
            run_id="run-1",
            idempotency_key="fixed-idempotency-key",
        )
        self.assertEqual(lease.order_id, "order-1")

    async def test_create_order_normalizes_provider_unix_timestamps(self) -> None:
        created_at = int(datetime(2026, 9, 5, tzinfo=timezone.utc).timestamp())
        code_deadline_at = int(datetime(2026, 9, 5, 0, 15, tzinfo=timezone.utc).timestamp())
        rent_expires_at_ms = int(datetime(2026, 9, 6, tzinfo=timezone.utc).timestamp() * 1000)
        transport = FakeTransport(
            [
                response(
                    200,
                    {
                        "orderId": "order-epoch",
                        "email": "epoch@example.com",
                        "status": "waiting_code",
                        "otp": [],
                        "createdAt": str(created_at),
                        "codeDeadlineAt": code_deadline_at,
                        "rentExpiresAt": str(rent_expires_at_ms),
                    },
                )
            ]
        )
        lease = await self.provider(transport).create_email(
            service_code="openai",
            run_id="run-epoch",
            idempotency_key="fixed-idempotency-key",
        )
        self.assertEqual(lease.order_created_at, "2026-09-05T00:00:00+00:00")
        self.assertEqual(lease.code_deadline_at, "2026-09-05T00:15:00+00:00")
        self.assertEqual(lease.rent_expires_at, "2026-09-06T00:00:00+00:00")

    async def test_create_order_rejects_ambiguous_response_array(self) -> None:
        transport = FakeTransport(
            [response(200, {"data": [{"orderId": "one"}, {"orderId": "two"}]})]
        )
        with self.assertRaises(ProviderError) as raised:
            await self.provider(transport).create_email(
                service_code="openai",
                run_id="run-1",
                idempotency_key="fixed-idempotency-key",
            )
        self.assertEqual(raised.exception.code, "PROVIDER_ORDER_SCHEMA_UNKNOWN")

    async def test_http_429_is_retried_without_creating_another_operation(self) -> None:
        transport = FakeTransport(
            [
                response(
                    429,
                    {"code": "RATE_LIMITED", "message": "Try again later."},
                    {"Retry-After": "0"},
                ),
                response(200, {"data": [{"code": "openai", "name": "OpenAI"}]}),
            ]
        )
        rows = await self.provider(transport).list_services()
        self.assertEqual(rows[0]["code"], "openai")
        self.assertEqual([call["method"] for call in transport.calls], ["GET", "GET"])

    async def test_non_retryable_provider_error_fails_after_one_request(self) -> None:
        transport = FakeTransport(
            [response(400, {"code": "INVALID_SERVICE", "message": "Invalid service."})]
        )
        with self.assertRaises(ProviderError) as raised:
            await self.provider(transport).list_services()
        self.assertEqual(raised.exception.code, "INVALID_SERVICE")
        self.assertFalse(raised.exception.retryable)
        self.assertEqual(len(transport.calls), 1)

    async def test_new_otp_is_selected_by_appended_index_even_when_value_repeats(self) -> None:
        transport = FakeTransport(
            [
                response(
                    200,
                    {
                        "orderId": "order-1",
                        "status": "waiting_code",
                        "otp": ["123456", "123456"],
                    },
                )
            ]
        )
        lease = EmailLease(
            run_id="run-1",
            order_id="order-1",
            email="a@example.com",
            order_created_at="2026-08-31T00:00:00Z",
            status="waiting_code",
            last_seen_otp_count=1,
        )
        receipt = await self.provider(transport).wait_for_new_otp(
            lease,
            timeout_seconds=1,
        )
        self.assertEqual(receipt.index, 1)
        self.assertEqual(receipt.code, "123456")
        self.assertEqual(lease.last_seen_otp_count, 2)
        self.assertEqual(lease.used_otp_indexes, {1})

    async def test_wait_survives_exhausted_transient_get_retry_cluster(self) -> None:
        transient = ProviderError(
            "temporary network failure",
            code="PROVIDER_NETWORK_ERROR",
            retryable=True,
            retry_after_seconds=0,
        )
        transport = FakeTransport(
            [
                transient,
                transient,
                transient,
                response(
                    200,
                    {
                        "orderId": "order-recovery",
                        "status": "waiting_code",
                        "otp": [{"code": "246810", "receivedAt": datetime.now(timezone.utc).isoformat()}],
                    },
                ),
            ]
        )
        lease = EmailLease(
            run_id="run-recovery",
            order_id="order-recovery",
            email="recovery@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
        )
        progress: list[dict[str, object]] = []

        receipt = await self.provider(transport).wait_for_new_otp(
            lease,
            timeout_seconds=10,
            progress_sink=progress.append,
        )

        self.assertEqual(receipt.code, "246810")
        self.assertEqual(len(transport.calls), 4)
        self.assertEqual(progress[0]["phase"], "provider_retrying")
        self.assertEqual(progress[0]["consecutiveTransientFailures"], 1)

    async def test_wait_honors_retry_after_across_an_exhausted_get_cluster(self) -> None:
        transport = FakeTransport(
            [
                response(429, {"code": "RATE_LIMITED"}, {"Retry-After": "2"}),
                response(429, {"code": "RATE_LIMITED"}, {"Retry-After": "2"}),
                response(429, {"code": "RATE_LIMITED"}, {"Retry-After": "2"}),
                response(
                    200,
                    {
                        "orderId": "order-rate-limit",
                        "status": "waiting_code",
                        "otp": [{"code": "864200", "receivedAt": datetime.now(timezone.utc).isoformat()}],
                    },
                ),
            ]
        )
        lease = EmailLease(
            run_id="run-rate-limit",
            order_id="order-rate-limit",
            email="rate-limit@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
        )
        fake_sleep = AsyncMock()

        with patch("chatgpt_registration.email_provider.asyncio.sleep", fake_sleep):
            receipt = await self.provider(transport).wait_for_new_otp(
                lease,
                timeout_seconds=20,
            )

        self.assertEqual(receipt.index, 0)
        self.assertEqual(len(transport.calls), 4)
        self.assertGreaterEqual(fake_sleep.await_count, 3)
        self.assertTrue(all(call.args[0] >= 2 for call in fake_sleep.await_args_list))

    async def test_terminal_order_is_not_retried(self) -> None:
        transport = FakeTransport(
            [
                response(
                    200,
                    {"orderId": "order-terminal", "status": "cancelled", "otp": []},
                )
            ]
        )
        lease = EmailLease(
            run_id="run-terminal",
            order_id="order-terminal",
            email="terminal@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
        )

        with self.assertRaises(ProviderError) as raised:
            await self.provider(transport).wait_for_new_otp(lease, timeout_seconds=10)

        self.assertEqual(raised.exception.code, "PROVIDER_ORDER_TERMINAL")
        self.assertFalse(raised.exception.retryable)
        self.assertEqual(lease.status, "cancelled")
        self.assertEqual(len(transport.calls), 1)

    async def test_waiting_order_that_becomes_cancelled_is_terminal_without_posting_cancel(self) -> None:
        transport = FakeTransport(
            [
                response(200, {"orderId": "order-transition", "status": "waiting_code", "otp": []}),
                response(200, {"orderId": "order-transition", "status": "cancelled", "otp": []}),
            ]
        )
        lease = EmailLease(
            run_id="run-transition",
            order_id="order-transition",
            email="transition@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
        )

        with self.assertRaises(ProviderError) as raised:
            await self.provider(transport).wait_for_new_otp(lease, timeout_seconds=10)

        self.assertEqual(raised.exception.code, "PROVIDER_ORDER_TERMINAL")
        self.assertEqual([call["method"] for call in transport.calls], ["GET", "GET"])

    async def test_candidate_is_evaluated_before_terminal_status(self) -> None:
        transport = FakeTransport(
            [
                response(
                    200,
                    {
                        "orderId": "order-terminal-candidate",
                        "status": "cancelled",
                        "otp": [{"code": "975310", "receivedAt": datetime.now(timezone.utc).isoformat()}],
                    },
                )
            ]
        )
        lease = EmailLease(
            run_id="run-terminal-candidate",
            order_id="order-terminal-candidate",
            email="terminal-candidate@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
        )

        receipt = await self.provider(transport).wait_for_new_otp(lease, timeout_seconds=10)

        self.assertEqual(receipt.index, 0)
        self.assertEqual(lease.status, "cancelled")

    async def test_order_mismatch_and_otp_history_regression_fail_without_retry(self) -> None:
        mismatch_transport = FakeTransport(
            [response(200, {"orderId": "different-order", "status": "waiting_code", "otp": []})]
        )
        mismatch = EmailLease(
            run_id="run-mismatch",
            order_id="expected-order",
            email="mismatch@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
        )
        with self.assertRaises(ProviderError) as mismatch_error:
            await self.provider(mismatch_transport).wait_for_new_otp(mismatch, timeout_seconds=10)
        self.assertEqual(mismatch_error.exception.code, "PROVIDER_ORDER_MISMATCH")
        self.assertEqual(len(mismatch_transport.calls), 1)

        regression_transport = FakeTransport(
            [response(200, {"orderId": "order-regression", "status": "waiting_code", "otp": ["111111"]})]
        )
        regression = EmailLease(
            run_id="run-regression",
            order_id="order-regression",
            email="regression@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
            last_seen_otp_count=2,
        )
        with self.assertRaises(ProviderError) as regression_error:
            await self.provider(regression_transport).wait_for_new_otp(regression, timeout_seconds=10)
        self.assertEqual(regression_error.exception.code, "PROVIDER_OTP_HISTORY_REGRESSED")
        self.assertEqual(regression.last_seen_otp_count, 2)
        self.assertEqual(len(regression_transport.calls), 1)

    async def test_provider_first_code_deadline_is_typed_separately(self) -> None:
        transport = FakeTransport(
            [
                response(
                    200,
                    {
                        "orderId": "order-deadline",
                        "status": "waiting_code",
                        "otp": [],
                        "codeDeadlineAt": (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat(),
                    },
                )
            ]
        )
        lease = EmailLease(
            run_id="run-deadline",
            order_id="order-deadline",
            email="deadline@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
        )

        with self.assertRaises(OtpTimeoutError) as raised:
            await self.provider(transport).wait_for_new_otp(lease, timeout_seconds=10)

        self.assertEqual(raised.exception.deadline_reason, "first_code_deadline")

    async def test_old_timestamp_is_marked_seen_before_newer_otp_is_returned(self) -> None:
        now = datetime.now(timezone.utc)
        old = (now - timedelta(minutes=10)).isoformat()
        new = (now + timedelta(seconds=1)).isoformat()
        transport = FakeTransport(
            [
                response(
                    200,
                    {
                        "orderId": "order-1",
                        "status": "waiting_code",
                        "otp": [{"code": "111111", "receivedAt": old}],
                    },
                ),
                response(
                    200,
                    {
                        "orderId": "order-1",
                        "status": "waiting_code",
                        "otp": [
                            {"code": "111111", "receivedAt": old},
                            {"code": "222222", "receivedAt": new},
                        ],
                    },
                ),
            ]
        )
        lease = EmailLease(
            run_id="run-1",
            order_id="order-1",
            email="a@example.com",
            order_created_at=old,
            status="waiting_code",
        )
        receipt = await self.provider(transport).wait_for_new_otp(
            lease,
            timeout_seconds=1,
            not_before=now,
        )
        self.assertEqual(receipt.index, 1)
        self.assertEqual(receipt.code, "222222")
        self.assertEqual(lease.last_seen_otp_count, 2)

    async def test_numeric_otp_timestamp_is_normalized_before_not_before_comparison(self) -> None:
        now = datetime.now(timezone.utc).replace(microsecond=0)
        received_at_ms = int((now + timedelta(seconds=1)).timestamp() * 1000)
        transport = FakeTransport(
            [
                response(
                    200,
                    {
                        "orderId": "order-epoch-otp",
                        "status": "waiting_code",
                        "otp": [{"code": "654321", "receivedAt": received_at_ms}],
                    },
                )
            ]
        )
        lease = EmailLease(
            run_id="run-epoch-otp",
            order_id="order-epoch-otp",
            email="epoch@example.com",
            order_created_at=now.isoformat(),
            status="waiting_code",
        )
        receipt = await self.provider(transport).wait_for_new_otp(
            lease,
            timeout_seconds=1,
            not_before=now,
        )
        self.assertEqual(receipt.code, "654321")
        self.assertEqual(receipt.received_at, (now + timedelta(seconds=1)).isoformat())

    async def test_cancel_only_when_order_is_waiting_and_has_no_otp(self) -> None:
        unused_transport = FakeTransport(
            [
                response(
                    200,
                    {"orderId": "order-1", "status": "waiting_code", "otp": []},
                ),
                response(200, {"orderId": "order-1", "status": "cancelled"}),
            ]
        )
        unused = EmailLease(
            run_id="run-1",
            order_id="order-1",
            email="a@example.com",
            order_created_at="2026-08-31T00:00:00Z",
            status="waiting_code",
        )
        self.assertTrue(await self.provider(unused_transport).cancel_if_unused(unused))
        self.assertEqual([call["method"] for call in unused_transport.calls], ["GET", "POST"])

        used_transport = FakeTransport(
            [
                response(
                    200,
                    {"orderId": "order-2", "status": "waiting_code", "otp": ["123456"]},
                )
            ]
        )
        used = EmailLease(
            run_id="run-2",
            order_id="order-2",
            email="b@example.com",
            order_created_at="2026-08-31T00:00:00Z",
            status="waiting_code",
        )
        self.assertFalse(await self.provider(used_transport).cancel_if_unused(used))
        self.assertEqual([call["method"] for call in used_transport.calls], ["GET"])
