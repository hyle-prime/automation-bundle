from __future__ import annotations

import asyncio
import json
import os
import random
import socket
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Callable, Protocol
from uuid import uuid4

from .models import EmailLease, OtpReceipt
from .retry import retry_async


DEFAULT_BASE_URL = "https://otpgmail.net/v1"


@dataclass(slots=True)
class TransportResponse:
    status: int
    headers: dict[str, str]
    body: bytes


class AsyncHttpTransport(Protocol):
    async def request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str],
        body: bytes | None,
        timeout_seconds: float,
    ) -> TransportResponse:
        raise NotImplementedError


class UrllibTransport:
    async def request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str],
        body: bytes | None,
        timeout_seconds: float,
    ) -> TransportResponse:
        return await asyncio.to_thread(
            self._request_sync,
            method,
            url,
            headers,
            body,
            timeout_seconds,
        )

    @staticmethod
    def _request_sync(
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None,
        timeout_seconds: float,
    ) -> TransportResponse:
        request = urllib.request.Request(
            url=url,
            data=body,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
                return TransportResponse(
                    status=int(response.status),
                    headers={key.lower(): value for key, value in response.headers.items()},
                    body=response.read(),
                )
        except urllib.error.HTTPError as error:
            return TransportResponse(
                status=int(error.code),
                headers={key.lower(): value for key, value in error.headers.items()},
                body=error.read(),
            )
        except (urllib.error.URLError, TimeoutError, socket.timeout) as error:
            raise ProviderError(
                "Email provider network request failed.",
                code="PROVIDER_NETWORK_ERROR",
                retryable=True,
            ) from error


class ProviderError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        code: str,
        retryable: bool,
        status_code: int | None = None,
        retry_after_seconds: float | None = None,
        deadline_reason: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable
        self.status_code = status_code
        self.retry_after_seconds = retry_after_seconds
        self.deadline_reason = deadline_reason


class ProviderConfigurationError(ProviderError):
    def __init__(self, message: str, code: str = "PROVIDER_NOT_CONFIGURED") -> None:
        super().__init__(message, code=code, retryable=False)


class OtpTimeoutError(ProviderError):
    def __init__(self, deadline_reason: str) -> None:
        super().__init__(
            "No new OTP arrived before the configured deadline.",
            code="OTP_TIMEOUT",
            retryable=False,
            deadline_reason=deadline_reason,
        )


def _parse_retry_after(value: str | None) -> float | None:
    if not value:
        return None
    stripped = value.strip()
    try:
        return max(0.0, float(stripped))
    except ValueError:
        try:
            target = parsedate_to_datetime(stripped)
        except (TypeError, ValueError, OverflowError):
            return None
        if target.tzinfo is None:
            target = target.replace(tzinfo=timezone.utc)
        return max(0.0, (target - datetime.now(timezone.utc)).total_seconds())


def parse_provider_datetime(value: object) -> datetime | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        timestamp = float(value)
    elif isinstance(value, str) and value.strip():
        normalized = value.strip().replace("Z", "+00:00")
        numeric = normalized.replace(".", "", 1)
        if numeric.isdigit():
            timestamp = float(normalized)
        else:
            try:
                parsed = datetime.fromisoformat(normalized)
            except ValueError:
                return None
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.astimezone(timezone.utc)
    else:
        return None

    # OtpGmail currently returns Unix seconds, while some provider fields can
    # use milliseconds. Keep both accepted at this provider boundary.
    if timestamp >= 100_000_000_000:
        timestamp /= 1000
    try:
        parsed = datetime.fromtimestamp(timestamp, tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return None
    if parsed.year < 2000 or parsed.year > 2200:
        return None
    return parsed


def _provider_datetime_text(value: object) -> str | None:
    parsed = parse_provider_datetime(value)
    if parsed is not None:
        return parsed.isoformat()
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _safe_provider_message(payload: object, fallback: str) -> tuple[str, str]:
    if not isinstance(payload, dict):
        return fallback, "PROVIDER_HTTP_ERROR"
    error = payload.get("error")
    if isinstance(error, dict):
        code = str(error.get("code") or "PROVIDER_HTTP_ERROR")[:100]
        message = str(error.get("message") or fallback)[:500]
        return message, code
    message = str(payload.get("message") or fallback)[:500]
    code = str(payload.get("code") or "PROVIDER_HTTP_ERROR")[:100]
    return message, code


class OtpGmailProvider:
    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str = DEFAULT_BASE_URL,
        transport: AsyncHttpTransport | None = None,
        request_timeout_seconds: float = 20.0,
        poll_min_seconds: float = 3.0,
        poll_max_seconds: float = 5.0,
        random_source: random.Random | None = None,
    ) -> None:
        resolved_key = (api_key or os.environ.get("OTPGMAIL_API_KEY", "")).strip()
        if not resolved_key:
            raise ProviderConfigurationError(
                "OTPGMAIL_API_KEY is not configured in the worker environment."
            )
        if not base_url.startswith("https://"):
            raise ProviderConfigurationError(
                "Email provider base URL must use HTTPS.",
                code="PROVIDER_URL_UNSAFE",
            )
        if poll_min_seconds < 0 or poll_max_seconds < poll_min_seconds:
            raise ValueError("Invalid provider polling interval.")
        self._api_key = resolved_key
        self._base_url = base_url.rstrip("/")
        self._transport = transport or UrllibTransport()
        self._request_timeout_seconds = request_timeout_seconds
        self._poll_min_seconds = poll_min_seconds
        self._poll_max_seconds = poll_max_seconds
        self._random = random_source or random.Random()

    async def _request_json_once(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, object] | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> object:
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {self._api_key}",
            "User-Agent": "gologin-ui-automation-registration/1.0",
        }
        encoded: bytes | None = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            encoded = json.dumps(body, separators=(",", ":")).encode("utf-8")
        if extra_headers:
            headers.update(extra_headers)
        response = await self._transport.request(
            method,
            f"{self._base_url}{path}",
            headers=headers,
            body=encoded,
            timeout_seconds=self._request_timeout_seconds,
        )
        try:
            payload: object = json.loads(response.body.decode("utf-8")) if response.body else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ProviderError(
                "Email provider returned non-JSON data.",
                code="PROVIDER_INVALID_RESPONSE",
                retryable=response.status >= 500,
                status_code=response.status,
            ) from error
        if 200 <= response.status < 300:
            if isinstance(payload, dict) and payload.get("success") is False:
                message, code = _safe_provider_message(payload, "Email provider rejected the request.")
                raise ProviderError(message, code=code, retryable=False, status_code=response.status)
            return payload
        retry_after = _parse_retry_after(response.headers.get("retry-after"))
        message, code = _safe_provider_message(
            payload,
            f"Email provider returned HTTP {response.status}.",
        )
        retryable = response.status == 429 or response.status == 408 or response.status >= 500
        raise ProviderError(
            message,
            code=code,
            retryable=retryable,
            status_code=response.status,
            retry_after_seconds=retry_after,
        )

    async def _request_json(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, object] | None = None,
        extra_headers: dict[str, str] | None = None,
        attempts: int = 3,
    ) -> object:
        return await retry_async(
            lambda: self._request_json_once(
                method,
                path,
                body=body,
                extra_headers=extra_headers,
            ),
            attempts=attempts,
            should_retry=lambda error: isinstance(error, ProviderError) and error.retryable,
            retry_after_seconds=lambda error: (
                error.retry_after_seconds if isinstance(error, ProviderError) else None
            ),
            base_delay_seconds=0.5,
            max_delay_seconds=10.0,
            max_elapsed_seconds=45.0,
            random_source=self._random.random,
        )

    @staticmethod
    def _unwrap(payload: object) -> object:
        if isinstance(payload, dict):
            for key in ("data", "result"):
                nested = payload.get(key)
                if isinstance(nested, (dict, list)):
                    return nested
        return payload

    @staticmethod
    def _service_rows(payload: object) -> list[dict[str, object]]:
        unwrapped = OtpGmailProvider._unwrap(payload)
        if isinstance(unwrapped, dict):
            for key in ("services", "items"):
                rows = unwrapped.get(key)
                if isinstance(rows, list):
                    unwrapped = rows
                    break
        if not isinstance(unwrapped, list):
            raise ProviderError(
                "GET /v1/services response does not contain a service list.",
                code="PROVIDER_SERVICE_SCHEMA_UNKNOWN",
                retryable=False,
            )
        return [row for row in unwrapped if isinstance(row, dict)]

    async def list_services(self) -> list[dict[str, object]]:
        payload = await self._request_json("GET", "/services")
        return self._service_rows(payload)

    async def assert_service_supported(self, service_code: str) -> dict[str, object]:
        normalized = service_code.strip().casefold()
        if not normalized:
            raise ProviderConfigurationError("Email provider service code is required.")
        rows = await self.list_services()
        matches: list[dict[str, object]] = []
        for row in rows:
            values = [
                row.get("code"),
                row.get("service"),
                row.get("serviceCode"),
                row.get("id"),
            ]
            if any(isinstance(value, str) and value.strip().casefold() == normalized for value in values):
                matches.append(row)
        if len(matches) != 1:
            reason = "not present" if not matches else "ambiguous"
            raise ProviderConfigurationError(
                f"Service code is {reason} in GET /v1/services.",
                code="EMAIL_PROVIDER_BLOCKER",
            )
        selected = matches[0]
        availability = next(
            (
                selected[key]
                for key in ("status", "available", "enabled")
                if key in selected and selected[key] is not None
            ),
            None,
        )
        unavailable = availability is False or availability == 0 or (
            isinstance(availability, str)
            and availability.strip().casefold().replace("-", "_").replace(" ", "_")
            in {"unavailable", "disabled", "inactive", "sold_out", "out_of_stock", "closed"}
        )
        if unavailable:
            raise ProviderConfigurationError(
                "Service code is explicitly unavailable in GET /v1/services.",
                code="EMAIL_PROVIDER_BLOCKER",
            )
        return selected

    @staticmethod
    def _order_payload(payload: object) -> dict[str, object]:
        unwrapped = OtpGmailProvider._unwrap(payload)
        if (
            isinstance(unwrapped, list)
            and len(unwrapped) == 1
            and isinstance(unwrapped[0], dict)
        ):
            unwrapped = unwrapped[0]
        if not isinstance(unwrapped, dict):
            raise ProviderError(
                "Email provider order response has an unknown schema.",
                code="PROVIDER_ORDER_SCHEMA_UNKNOWN",
                retryable=False,
            )
        return unwrapped

    @staticmethod
    def _otp_entries(order: dict[str, object]) -> list[object]:
        value = order.get("otp")
        if value is None:
            return []
        if not isinstance(value, list):
            raise ProviderError(
                "Email provider otp field is not an array.",
                code="PROVIDER_OTP_SCHEMA_UNKNOWN",
                retryable=False,
            )
        return value

    async def create_email(
        self,
        *,
        service_code: str,
        run_id: str,
        idempotency_key: str | None = None,
    ) -> EmailLease:
        request_key = idempotency_key or str(uuid4())
        payload = await self._request_json(
            "POST",
            "/orders",
            body={"service": service_code, "quantity": 1},
            extra_headers={"Idempotency-Key": request_key},
            attempts=4,
        )
        order = self._order_payload(payload)
        order_id = str(order.get("orderId") or "").strip()
        email = str(order.get("email") or "").strip()
        if not order_id or not email or "@" not in email:
            raise ProviderError(
                "Email provider did not return orderId and email.",
                code="PROVIDER_ORDER_SCHEMA_UNKNOWN",
                retryable=False,
            )
        entries = self._otp_entries(order)
        return EmailLease(
            run_id=run_id,
            order_id=order_id,
            email=email,
            order_created_at=(
                _provider_datetime_text(order.get("createdAt"))
                or datetime.now(timezone.utc).isoformat()
            ),
            status=str(order.get("status") or "unknown"),
            last_seen_otp_count=len(entries),
            code_deadline_at=(
                _provider_datetime_text(order.get("codeDeadlineAt"))
            ),
            rent_expires_at=(
                _provider_datetime_text(order.get("rentExpiresAt"))
            ),
        )

    async def get_order(self, lease: EmailLease) -> dict[str, object]:
        payload = await self._request_json("GET", f"/orders/{lease.order_id}")
        order = self._order_payload(payload)
        returned_id = str(order.get("orderId") or lease.order_id)
        if returned_id != lease.order_id:
            raise ProviderError(
                "Email provider returned a different orderId.",
                code="PROVIDER_ORDER_MISMATCH",
                retryable=False,
            )
        lease.status = str(order.get("status") or lease.status)
        if order.get("codeDeadlineAt"):
            lease.code_deadline_at = _provider_datetime_text(order["codeDeadlineAt"])
        if order.get("rentExpiresAt"):
            lease.rent_expires_at = _provider_datetime_text(order["rentExpiresAt"])
        return order

    async def mark_existing_otps_seen(self, lease: EmailLease) -> int:
        order = await self.get_order(lease)
        entries = self._otp_entries(order)
        if len(entries) < lease.last_seen_otp_count:
            raise ProviderError(
                "Email provider OTP history shrank unexpectedly.",
                code="PROVIDER_OTP_HISTORY_REGRESSED",
                retryable=False,
            )
        lease.last_seen_otp_count = len(entries)
        return len(entries)

    @staticmethod
    def _otp_code(entry: object) -> str:
        if isinstance(entry, (str, int)):
            value = str(entry).strip()
        elif isinstance(entry, dict):
            value = str(entry.get("code") or entry.get("otp") or entry.get("value") or "").strip()
        else:
            value = ""
        if not value or len(value) > 64:
            raise ProviderError(
                "Email provider returned an invalid OTP entry.",
                code="PROVIDER_OTP_SCHEMA_UNKNOWN",
                retryable=False,
            )
        return value

    @staticmethod
    def _otp_received_at(entry: object) -> str | None:
        if not isinstance(entry, dict):
            return None
        for key in ("receivedAt", "createdAt", "timestamp"):
            normalized = _provider_datetime_text(entry.get(key))
            if normalized:
                return normalized
        return None

    async def wait_for_new_otp(
        self,
        lease: EmailLease,
        *,
        timeout_seconds: float,
        not_before: datetime | None = None,
        progress_sink: Callable[[dict[str, object]], None] | None = None,
    ) -> OtpReceipt:
        started_at = time.monotonic()
        deadline = started_at + timeout_seconds
        consecutive_transient_failures = 0
        last_progress_at = 0.0
        last_progress_phase = ""
        last_successful_poll_at: str | None = None

        def decorate_wait_error(error: ProviderError) -> ProviderError:
            error.last_successful_poll_at = last_successful_poll_at
            error.poll_elapsed_ms = round(max(0.0, time.monotonic() - started_at) * 1000)
            return error

        def emit_progress(details: dict[str, object], *, force: bool = False) -> None:
            nonlocal last_progress_at, last_progress_phase
            if progress_sink is None:
                return
            current = time.monotonic()
            phase = str(details.get("phase") or "waiting_otp")
            if not force and phase == last_progress_phase and current - last_progress_at < 30.0:
                return
            try:
                progress_sink(details)
                last_progress_at = current
                last_progress_phase = phase
            except Exception:
                # Diagnostic reporting must never terminate an OTP lease.
                pass

        lower_bound = (
            not_before.astimezone(timezone.utc) - timedelta(seconds=5)
            if not_before is not None
            else None
        )
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise decorate_wait_error(OtpTimeoutError("worker_window"))
            try:
                order = await asyncio.wait_for(self.get_order(lease), timeout=remaining)
            except TimeoutError:
                raise decorate_wait_error(OtpTimeoutError("worker_window"))
            except ProviderError as error:
                if not error.retryable:
                    raise decorate_wait_error(error)
                consecutive_transient_failures += 1
                delay = max(
                    self._random.uniform(self._poll_min_seconds, self._poll_max_seconds),
                    max(0.0, error.retry_after_seconds or 0.0),
                )
                remaining = deadline - time.monotonic()
                if remaining <= 0 or delay > remaining:
                    raise decorate_wait_error(OtpTimeoutError("worker_window"))
                now_utc = datetime.now(timezone.utc)
                emit_progress(
                    {
                        "phase": "provider_retrying",
                        "providerStatus": lease.status,
                        "observedOtpCount": lease.last_seen_otp_count,
                        "consecutiveTransientFailures": consecutive_transient_failures,
                        "providerErrorCode": error.code,
                        "retryAfterMs": round(delay * 1000),
                        "remainingMs": round(remaining * 1000),
                        "nextPollAt": (now_utc + timedelta(seconds=delay)).isoformat(),
                    },
                    force=last_progress_phase != "provider_retrying",
                )
                await asyncio.sleep(delay)
                continue
            consecutive_transient_failures = 0
            if time.monotonic() >= deadline:
                raise decorate_wait_error(OtpTimeoutError("worker_window"))
            last_successful_poll_at = datetime.now(timezone.utc).isoformat()
            entries = self._otp_entries(order)
            if len(entries) < lease.last_seen_otp_count:
                raise decorate_wait_error(
                    ProviderError(
                        "Email provider OTP history shrank unexpectedly.",
                        code="PROVIDER_OTP_HISTORY_REGRESSED",
                        retryable=False,
                    )
                )
            start_index = lease.last_seen_otp_count
            candidate: tuple[int, object] | None = None
            for index in range(start_index, len(entries)):
                if index in lease.used_otp_indexes:
                    continue
                entry = entries[index]
                received_text = self._otp_received_at(entry)
                received_at = parse_provider_datetime(received_text)
                if lower_bound is not None and received_at is not None and received_at < lower_bound:
                    continue
                candidate = (index, entry)
            lease.last_seen_otp_count = len(entries)
            if candidate is not None:
                index, entry = candidate
                lease.used_otp_indexes.add(index)
                return OtpReceipt(
                    run_id=lease.run_id,
                    order_id=lease.order_id,
                    index=index,
                    code=self._otp_code(entry),
                    received_at=self._otp_received_at(entry),
                )
            status = lease.status.strip().casefold()
            if status in {"cancelled", "canceled", "expired", "failed", "error"}:
                raise decorate_wait_error(
                    ProviderError(
                        f"Email provider order entered terminal status {lease.status}.",
                        code="PROVIDER_ORDER_TERMINAL",
                        retryable=False,
                    )
                )
            provider_deadline = parse_provider_datetime(lease.code_deadline_at)
            if provider_deadline is not None and provider_deadline <= datetime.now(timezone.utc):
                raise decorate_wait_error(OtpTimeoutError("first_code_deadline"))
            delay = self._random.uniform(self._poll_min_seconds, self._poll_max_seconds)
            remaining = deadline - time.monotonic()
            if remaining <= 0 or delay > remaining:
                raise decorate_wait_error(OtpTimeoutError("worker_window"))
            now_utc = datetime.now(timezone.utc)
            emit_progress(
                {
                    "phase": "waiting_otp",
                    "providerStatus": lease.status,
                    "observedOtpCount": len(entries),
                    "lastSuccessfulPollAt": last_successful_poll_at,
                    "pollElapsedMs": round(max(0.0, time.monotonic() - started_at) * 1000),
                    "remainingMs": round(remaining * 1000),
                    "consecutiveTransientFailures": 0,
                    "nextPollInMs": round(delay * 1000),
                    "nextPollAt": (now_utc + timedelta(seconds=delay)).isoformat(),
                },
                force=last_progress_phase != "waiting_otp",
            )
            await asyncio.sleep(delay)

    async def cancel_if_unused(self, lease: EmailLease) -> bool:
        order = await self.get_order(lease)
        entries = self._otp_entries(order)
        if entries or lease.status.strip().casefold() != "waiting_code":
            return False
        try:
            await self._request_json_once("POST", f"/orders/{lease.order_id}/cancel")
            lease.status = "cancelled"
            return True
        except ProviderError as error:
            if not error.retryable:
                raise
            reconciled = await self.get_order(lease)
            status = str(reconciled.get("status") or lease.status).strip().casefold()
            if status in {"cancelled", "canceled"}:
                lease.status = status
                return True
            raise
