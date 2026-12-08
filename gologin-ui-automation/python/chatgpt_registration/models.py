from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import date, datetime, timezone
from enum import Enum
from pathlib import Path
from typing import Any


class RegistrationState(str, Enum):
    START = "START"
    BROWSER_READY = "BROWSER_READY"
    SIGNUP_PAGE = "SIGNUP_PAGE"
    EMAIL_SUBMITTED = "EMAIL_SUBMITTED"
    PASSWORD_PAGE = "PASSWORD_PAGE"
    PASSWORD_SUBMITTED = "PASSWORD_SUBMITTED"
    WAITING_OTP = "WAITING_OTP"
    OTP_RECEIVED = "OTP_RECEIVED"
    OTP_SUBMITTED = "OTP_SUBMITTED"
    PROFILE_PAGE = "PROFILE_PAGE"
    PROFILE_SUBMITTED = "PROFILE_SUBMITTED"
    WAITING_AUTH = "WAITING_AUTH"
    AUTHENTICATED = "AUTHENTICATED"
    SUCCESS = "SUCCESS"
    INVALID_INPUT = "INVALID_INPUT"
    ACCOUNT_EXISTS = "ACCOUNT_EXISTS"
    OTP_TIMEOUT = "OTP_TIMEOUT"
    OTP_INVALID = "OTP_INVALID"
    OTP_EXPIRED = "OTP_EXPIRED"
    NETWORK_ERROR = "NETWORK_ERROR"
    UNKNOWN_PAGE = "UNKNOWN_PAGE"
    AUTH_FAILED = "AUTH_FAILED"
    HUMAN_CHECKPOINT = "HUMAN_CHECKPOINT"
    PROVIDER_ERROR = "PROVIDER_ERROR"
    FAILED = "FAILED"


TERMINAL_STATES = {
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
}


ALLOWED_TRANSITIONS: dict[RegistrationState, set[RegistrationState]] = {
    RegistrationState.START: {
        RegistrationState.BROWSER_READY,
        RegistrationState.INVALID_INPUT,
        RegistrationState.PROVIDER_ERROR,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.AUTH_FAILED,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.FAILED,
    },
    RegistrationState.BROWSER_READY: {
        RegistrationState.SIGNUP_PAGE,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.AUTH_FAILED,
        RegistrationState.FAILED,
    },
    RegistrationState.SIGNUP_PAGE: {
        RegistrationState.EMAIL_SUBMITTED,
        RegistrationState.PROVIDER_ERROR,
        RegistrationState.ACCOUNT_EXISTS,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.EMAIL_SUBMITTED: {
        RegistrationState.PASSWORD_PAGE,
        RegistrationState.WAITING_OTP,
        RegistrationState.ACCOUNT_EXISTS,
        RegistrationState.INVALID_INPUT,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.PASSWORD_PAGE: {
        RegistrationState.PASSWORD_SUBMITTED,
        RegistrationState.PROVIDER_ERROR,
        RegistrationState.INVALID_INPUT,
        RegistrationState.ACCOUNT_EXISTS,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.PASSWORD_SUBMITTED: {
        RegistrationState.WAITING_OTP,
        RegistrationState.INVALID_INPUT,
        RegistrationState.ACCOUNT_EXISTS,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.WAITING_OTP: {
        RegistrationState.PASSWORD_PAGE,
        RegistrationState.OTP_RECEIVED,
        RegistrationState.OTP_TIMEOUT,
        RegistrationState.PROVIDER_ERROR,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.FAILED,
    },
    RegistrationState.OTP_RECEIVED: {
        RegistrationState.OTP_SUBMITTED,
        RegistrationState.OTP_INVALID,
        RegistrationState.OTP_EXPIRED,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.OTP_SUBMITTED: {
        RegistrationState.PROFILE_PAGE,
        RegistrationState.WAITING_AUTH,
        RegistrationState.AUTHENTICATED,
        RegistrationState.OTP_INVALID,
        RegistrationState.OTP_EXPIRED,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.OTP_INVALID: {
        RegistrationState.WAITING_OTP,
        RegistrationState.PROVIDER_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.OTP_EXPIRED: {
        RegistrationState.WAITING_OTP,
        RegistrationState.PROVIDER_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.PROFILE_PAGE: {
        RegistrationState.PROFILE_SUBMITTED,
        RegistrationState.INVALID_INPUT,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.FAILED,
    },
    RegistrationState.PROFILE_SUBMITTED: {
        RegistrationState.WAITING_AUTH,
        RegistrationState.AUTHENTICATED,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.AUTH_FAILED,
        RegistrationState.FAILED,
    },
    RegistrationState.WAITING_AUTH: {
        RegistrationState.AUTHENTICATED,
        RegistrationState.HUMAN_CHECKPOINT,
        RegistrationState.UNKNOWN_PAGE,
        RegistrationState.NETWORK_ERROR,
        RegistrationState.AUTH_FAILED,
        RegistrationState.FAILED,
    },
    RegistrationState.AUTHENTICATED: {
        RegistrationState.SUCCESS,
        RegistrationState.AUTH_FAILED,
        RegistrationState.FAILED,
    },
}


class StateTransitionError(RuntimeError):
    pass


@dataclass(slots=True)
class StateHistoryEntry:
    state: RegistrationState
    timestamp: str
    reason: str | None = None


class StateMachine:
    def __init__(self) -> None:
        self.current_state = RegistrationState.START
        self.history: list[StateHistoryEntry] = [
            StateHistoryEntry(
                state=RegistrationState.START,
                timestamp=datetime.now(timezone.utc).isoformat(),
                reason="run_started",
            )
        ]

    def transition(self, next_state: RegistrationState, reason: str | None = None) -> None:
        if next_state == self.current_state:
            return
        if self.current_state in TERMINAL_STATES:
            raise StateTransitionError(
                f"Cannot leave terminal state {self.current_state.value}."
            )
        allowed = ALLOWED_TRANSITIONS.get(self.current_state, set())
        if next_state not in allowed:
            raise StateTransitionError(
                f"Transition {self.current_state.value} -> {next_state.value} is not allowed."
            )
        self.current_state = next_state
        self.history.append(
            StateHistoryEntry(
                state=next_state,
                timestamp=datetime.now(timezone.utc).isoformat(),
                reason=reason,
            )
        )

    def fail(self, state: RegistrationState, reason: str | None = None) -> None:
        if state not in TERMINAL_STATES or state == RegistrationState.SUCCESS:
            raise StateTransitionError(f"{state.value} is not a failure terminal state.")
        self.transition(state, reason)


@dataclass(slots=True)
class RegistrationConfig:
    run_id: str
    cdp_endpoint: str
    profile_name: str
    password: str
    full_name: str
    birthdate: str
    service_code: str
    headless: bool = False
    dom_timeout_ms: int = 60_000
    otp_timeout_ms: int = 180_000
    auth_timeout_ms: int = 180_000
    max_retries: int = 2
    screenshot_folder: str = "artifacts/registration-screenshots"
    result_path: str = "artifacts/registration-results.json"

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> RegistrationConfig:
        aliases = {
            "runId": "run_id",
            "cdpEndpoint": "cdp_endpoint",
            "profileName": "profile_name",
            "fullName": "full_name",
            "serviceCode": "service_code",
            "headless": "headless",
            "domTimeoutMs": "dom_timeout_ms",
            "otpTimeoutMs": "otp_timeout_ms",
            "authTimeoutMs": "auth_timeout_ms",
            "maxRetries": "max_retries",
            "screenshotFolder": "screenshot_folder",
            "resultPath": "result_path",
        }
        normalized = {aliases.get(key, key): value for key, value in raw.items()}
        expected = {
            "run_id",
            "cdp_endpoint",
            "profile_name",
            "password",
            "full_name",
            "birthdate",
            "service_code",
            "headless",
            "dom_timeout_ms",
            "otp_timeout_ms",
            "auth_timeout_ms",
            "max_retries",
            "screenshot_folder",
            "result_path",
        }
        unknown = set(normalized) - expected
        if unknown:
            raise ValueError(f"Unknown registration fields: {', '.join(sorted(unknown))}")
        config = cls(**normalized)
        config.validate()
        return config

    def validate(self) -> None:
        for label, value in (
            ("run_id", self.run_id),
            ("profile_name", self.profile_name),
            ("password", self.password),
            ("full_name", self.full_name),
            ("birthdate", self.birthdate),
            ("service_code", self.service_code),
            ("cdp_endpoint", self.cdp_endpoint),
        ):
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"{label} is required.")
        if len(self.run_id) > 128 or len(self.profile_name) > 200:
            raise ValueError("run_id or profile_name is too long.")
        if len(self.password) < 8 or len(self.password) > 256:
            raise ValueError("password must contain between 8 and 256 characters.")
        if len(self.full_name) > 200 or len(self.service_code) > 100:
            raise ValueError("full_name or service_code is too long.")
        if self.headless is not False:
            raise ValueError("GoLogin registration requires headless=false.")
        try:
            parsed_birthdate = date.fromisoformat(self.birthdate)
        except ValueError as error:
            raise ValueError("birthdate must use YYYY-MM-DD.") from error
        if parsed_birthdate >= date.today():
            raise ValueError("birthdate must be in the past.")
        for label, value, minimum, maximum in (
            ("dom_timeout_ms", self.dom_timeout_ms, 5_000, 300_000),
            ("otp_timeout_ms", self.otp_timeout_ms, 10_000, 900_000),
            ("auth_timeout_ms", self.auth_timeout_ms, 10_000, 600_000),
            ("max_retries", self.max_retries, 0, 5),
        ):
            if not isinstance(value, int) or value < minimum or value > maximum:
                raise ValueError(f"{label} must be between {minimum} and {maximum}.")
        Path(self.screenshot_folder)
        Path(self.result_path)


@dataclass(slots=True)
class EmailLease:
    run_id: str
    order_id: str
    email: str
    order_created_at: str
    status: str
    last_seen_otp_count: int = 0
    used_otp_indexes: set[int] = field(default_factory=set)
    code_deadline_at: str | None = None
    rent_expires_at: str | None = None


@dataclass(slots=True)
class OtpReceipt:
    run_id: str
    order_id: str
    index: int
    code: str = field(repr=False)
    received_at: str | None = None
    observed_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )


@dataclass(slots=True)
class RegistrationResult:
    run_id: str
    profile_name: str
    status: str
    state: RegistrationState
    started_at: str
    finished_at: str
    email: str | None = None
    provider_order_id: str | None = None
    error_category: str | None = None
    message: str | None = None
    current_url: str | None = None
    screenshot_path: str | None = None
    diagnostic_path: str | None = None
    retry_count: int = 0
    history: list[StateHistoryEntry] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["state"] = self.state.value
        data["history"] = [
            {
                "state": item.state.value,
                "timestamp": item.timestamp,
                "reason": item.reason,
            }
            for item in self.history
        ]
        return data
