from __future__ import annotations

import asyncio
import json
import sys
from datetime import datetime
from typing import Any

from .email_provider import OtpGmailProvider, ProviderError, parse_provider_datetime
from .manager import RegistrationManager
from .models import EmailLease, RegistrationConfig


MAX_INPUT_BYTES = 64 * 1024


def _write(payload: dict[str, object]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _read_request() -> dict[str, Any]:
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        raise ValueError("Registration worker input exceeds 64 KiB.")
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Registration worker input must be one UTF-8 JSON object.") from error
    if not isinstance(parsed, dict):
        raise ValueError("Registration worker input must be a JSON object.")
    return parsed


def _service_summary(row: dict[str, object]) -> dict[str, object]:
    def first_present(*keys: str) -> object | None:
        for key in keys:
            if key in row and row[key] is not None:
                return row[key]
        return None

    code = first_present("code", "service", "serviceCode", "id")
    name = first_present("name", "title", "label")
    status = first_present("status", "available", "enabled")
    stock = first_present("stock")
    return {
        "code": str(code) if code is not None else None,
        "name": str(name) if name is not None else None,
        "status": status if isinstance(status, (str, bool, int, float)) else None,
        "stock": stock if isinstance(stock, (int, float)) and not isinstance(stock, bool) else None,
    }


def _required_text(request: dict[str, Any], key: str, *, maximum: int = 500) -> str:
    value = request.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{key} is required.")
    value = value.strip()
    if len(value) > maximum:
        raise ValueError(f"{key} is too long.")
    return value


def _lease_from_request(request: dict[str, Any]) -> EmailLease:
    raw = request.get("lease")
    if not isinstance(raw, dict):
        raise ValueError("lease must be an object.")
    run_id = _required_text(raw, "runId", maximum=128)
    order_id = _required_text(raw, "orderId", maximum=500)
    email = _required_text(raw, "email", maximum=500)
    if "@" not in email:
        raise ValueError("lease.email is invalid.")
    order_created_at = _required_text(raw, "orderCreatedAt", maximum=100)
    status = _required_text(raw, "status", maximum=100)
    last_seen = raw.get("lastSeenOtpCount", 0)
    used_indexes = raw.get("usedOtpIndexes", [])
    if not isinstance(last_seen, int) or isinstance(last_seen, bool) or last_seen < 0:
        raise ValueError("lease.lastSeenOtpCount must be a non-negative integer.")
    if (
        not isinstance(used_indexes, list)
        or any(not isinstance(index, int) or isinstance(index, bool) or index < 0 for index in used_indexes)
    ):
        raise ValueError("lease.usedOtpIndexes must contain non-negative integers.")
    return EmailLease(
        run_id=run_id,
        order_id=order_id,
        email=email,
        order_created_at=order_created_at,
        status=status,
        last_seen_otp_count=last_seen,
        used_otp_indexes=set(used_indexes),
        code_deadline_at=(
            str(raw["codeDeadlineAt"]) if raw.get("codeDeadlineAt") else None
        ),
        rent_expires_at=(
            str(raw["rentExpiresAt"]) if raw.get("rentExpiresAt") else None
        ),
    )


def _lease_payload(lease: EmailLease) -> dict[str, object]:
    return {
        "runId": lease.run_id,
        "orderId": lease.order_id,
        "email": lease.email,
        "orderCreatedAt": lease.order_created_at,
        "status": lease.status,
        "lastSeenOtpCount": lease.last_seen_otp_count,
        "usedOtpIndexes": sorted(lease.used_otp_indexes),
        "codeDeadlineAt": lease.code_deadline_at,
        "rentExpiresAt": lease.rent_expires_at,
    }


async def _run_email_provider(mode: str, request: dict[str, Any]) -> int:
    provider = OtpGmailProvider()
    if mode == "email-create":
        lease = await provider.create_email(
            service_code=_required_text(request, "serviceCode", maximum=100),
            run_id=_required_text(request, "runId", maximum=128),
            idempotency_key=_required_text(request, "idempotencyKey", maximum=128),
        )
        _write({"type": "email-order", "lease": _lease_payload(lease)})
        return 0
    if mode == "email-wait":
        lease = _lease_from_request(request)
        profile_name = request.get("profileName")
        if profile_name is not None and (
            not isinstance(profile_name, str) or not profile_name.strip() or len(profile_name) > 200
        ):
            raise ValueError("profileName must be a non-empty string when provided.")
        timeout_seconds = request.get("timeoutSeconds")
        if (
            not isinstance(timeout_seconds, (int, float))
            or isinstance(timeout_seconds, bool)
            or timeout_seconds < 1
            or timeout_seconds > 900
        ):
            raise ValueError("timeoutSeconds must be between 1 and 900.")
        not_before_text = request.get("notBefore")
        not_before = None
        if not_before_text is not None:
            if not isinstance(not_before_text, str) or len(not_before_text) > 100:
                raise ValueError("notBefore must be an ISO timestamp.")
            not_before = parse_provider_datetime(not_before_text)
            if not_before is None:
                raise ValueError("notBefore must be an ISO or Unix timestamp.")
        def report_progress(details: dict[str, object]) -> None:
            retrying = details.get("phase") == "provider_retrying"
            _write(
                {
                    "type": "event",
                    "timestamp": datetime.now().astimezone().isoformat(),
                    "runId": lease.run_id,
                    "profileName": profile_name.strip() if isinstance(profile_name, str) else None,
                    "state": "WAITING_OTP",
                    "category": "provider_poll",
                    "message": (
                        "Email provider connection is temporarily unavailable; retrying the same order."
                        if retrying
                        else "Waiting for a new OTP from the email provider."
                    ),
                    "details": details,
                }
            )

        try:
            receipt = await provider.wait_for_new_otp(
                lease,
                timeout_seconds=float(timeout_seconds),
                not_before=not_before,
                progress_sink=report_progress,
            )
        except ProviderError as error:
            # Return the latest non-secret lease checkpoint even when this
            # worker window ends or the provider reports a terminal outcome.
            error.lease_payload = _lease_payload(lease)
            raise
        _write(
            {
                "type": "email-otp",
                "lease": _lease_payload(lease),
                "receipt": {
                    "runId": receipt.run_id,
                    "orderId": receipt.order_id,
                    "index": receipt.index,
                    "code": receipt.code,
                    "receivedAt": receipt.received_at,
                    "observedAt": receipt.observed_at,
                },
            }
        )
        receipt.code = ""
        return 0
    if mode == "email-cancel":
        lease = _lease_from_request(request)
        cancelled = await provider.cancel_if_unused(lease)
        _write(
            {
                "type": "email-cancel",
                "lease": _lease_payload(lease),
                "cancelled": cancelled,
            }
        )
        return 0
    raise ValueError("Unknown email provider mode.")


async def _run(request: dict[str, Any]) -> int:
    mode = str(request.pop("mode", "register"))
    if mode == "services":
        provider = OtpGmailProvider()
        rows = await provider.list_services()
        _write(
            {
                "type": "services",
                "services": [_service_summary(row) for row in rows],
                "count": len(rows),
            }
        )
        return 0
    if mode in {"email-create", "email-wait", "email-cancel"}:
        return await _run_email_provider(mode, request)
    if mode != "register":
        raise ValueError(
            "mode must be register, services, email-create, email-wait, or email-cancel."
        )
    config = RegistrationConfig.from_dict(request)
    manager = RegistrationManager(config, event_sink=_write)
    result = await manager.run()
    _write({"type": "result", "result": result.to_dict()})
    return 0 if result.status == "success" else 2


def main() -> int:
    try:
        request = _read_request()
        return asyncio.run(_run(request))
    except ProviderError as error:
        payload: dict[str, object] = {
            "type": "error",
            "category": error.code,
            "message": str(error),
            "retryable": error.retryable,
        }
        lease_payload = getattr(error, "lease_payload", None)
        if isinstance(lease_payload, dict):
            payload["lease"] = lease_payload
        if error.status_code is not None:
            payload["statusCode"] = error.status_code
        if error.retry_after_seconds is not None:
            payload["retryAfterMs"] = round(max(0.0, error.retry_after_seconds) * 1000)
        if error.deadline_reason:
            payload["deadlineReason"] = error.deadline_reason
        last_successful_poll_at = getattr(error, "last_successful_poll_at", None)
        if isinstance(last_successful_poll_at, str):
            payload["lastSuccessfulPollAt"] = last_successful_poll_at
        poll_elapsed_ms = getattr(error, "poll_elapsed_ms", None)
        if isinstance(poll_elapsed_ms, int):
            payload["pollElapsedMs"] = poll_elapsed_ms
        _write(payload)
        return 2
    except ValueError as error:
        _write(
            {
                "type": "error",
                "category": "INVALID_INPUT",
                "message": str(error),
                "retryable": False,
            }
        )
        return 2
    except KeyboardInterrupt:
        _write(
            {
                "type": "error",
                "category": "CANCELLED",
                "message": "Registration worker was interrupted.",
                "retryable": False,
            }
        )
        return 130
    except Exception as error:
        _write(
            {
                "type": "error",
                "category": "UNEXPECTED_ERROR",
                "message": str(error)[:500],
                "retryable": False,
            }
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
