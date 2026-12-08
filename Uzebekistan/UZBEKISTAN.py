from __future__ import annotations

import math
import os
import random
import json
import re
import sys
import time
import heapq
import bisect
from datetime import datetime
from contextlib import contextmanager
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Iterator, Mapping, Sequence

from v8_kernel import (
    PositiveOnlyRoutingConfig,
    PositiveOnlyRoutingKernel,
    RoutingPlan,
)
from portable_paths import module_file


def _configure_stdio() -> None:
    for stream_name in ("stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass


_configure_stdio()

# =====================================================================
# 1. CẤU HÌNH — POSITIVE-SUPPORT MULTI-LENGTH + V8 APPORTIONMENT
# =====================================================================
TOTAL_CARDS = 300
TOTAL_CARD_LENGTH = 16
# Route on the three permitted granularities in one V8 plan.
ROUTING_LENGTH_CANDIDATES = (8, 9, 10, 11)
PREFIX_LENGTHS = ROUTING_LENGTH_CANDIDATES

SUCCESS_LOG_PATH = module_file("success_card.txt")
ATTEMPT_EVENTS_PATH = module_file("attempt_events.jsonl")
OUTPUT_FILE_NAME = "UZBEKISTAN_card.txt"
EPOCH_STATE_PATH = module_file(".uz_batch_epoch")
RANDOM_SEED: int | str | bytes | None = 20260917
READ_STABILITY_ATTEMPTS = 3
EPOCH_LOCK_TIMEOUT_SECONDS = 5.0

# Deterministic fallback candidates remain eligible at every data volume. They
# carry zero observed mass unless they also occur in the positive-event log.
FALLBACK_BIN_POOL = ["6262780322", "626278037", "626278038", "626278032", "62628001515"]
FALLBACK_DATE_POOL = [
    "12/27",
    "12/28",
    "12/29",
    "12/30",
    "12/31",
    "11/29",
    "01/29",
    "04/29",
]
SYNTHETIC_SAFE_BINS = ["62627803", "62628001", "626278032", "62627802", "62627801"]

# Positive-support routing knobs (kept inside the V8 feasibility envelope).
EXPLORATION_FRACTION = 0.05
TEMPERATURE = 1.0                    # geometric interpolation; T>=1
PRIOR_STRENGTH_MIN = 3.0
PRIOR_STRENGTH_MAX = 10.0
PRIOR_STRENGTH_SCALE = 50.0          # heuristic mass scale; validate before tuning
MAX_ITEM_CAP_FRACTION = 0.50         # allow top BIN up to half the batch
MIN_ITEM_CAP = 5

# Multi-length inventory: fourteen keys keep the exploration channel dense enough
# to cover every selected key when the configured budget is large enough.
MAX_ELIGIBLE_PREFIXES = 14
PREFIX_SLOTS_BY_LENGTH = {8: 3, 9: 3, 10: 4, 11: 4}
LENGTH_SPECIFICITY_LOG_BONUS = 0.35
LENGTH_PRIOR_LOG_BONUS = 0.20
# Each observation contributes at most one unit of evidence across resolutions.
# The old specificity-on-evidence path remains opt-in for controlled ablations.
RESOLUTION_EVIDENCE_WEIGHTS = {8: 1.0, 9: 1.0, 10: 1.0, 11: 1.0}
ENABLE_LEGACY_EVIDENCE_SPECIFICITY = False

# Recency uses a normalized sequence of valid observations. This preserves the
# success-log contract while preventing blank/malformed file rows from changing
# decay.
RECENCY_HALFLIFE_FRACTION = 0.30
# Event-age decay has stable semantics as the log grows. It is intentionally
# not described as wall-clock recency because the legacy log has no timestamp.
RECENCY_MODE = "fixed_events"
RECENCY_HALFLIFE_EVENTS: float | None = 100.0
SUCCESS_LOG_DUPLICATE_POLICY = "keep_events"
MODEL_VALIDATION_DUPLICATE_POLICY = "exclude_seen_cards"
RECENCY_MAX_EVENT_AGE_HALFLIVES: float | None = 20.0

# PAN-free attempt feedback adjusts only the exact route recorded before the
# attempt. It never reconstructs a PAN or trains the free-digit model.
ATTEMPT_ROUTE_PRIOR_STRENGTH = 8.0
ATTEMPT_ROUTE_MIN_MULTIPLIER = 0.25
ATTEMPT_ROUTE_MAX_MULTIPLIER = 2.0
ATTEMPT_EVENT_MAX_UNIQUE_CREDENTIALS = 100_000
ATTEMPT_FAILURE_CLASSES = frozenset({
    "issuer_decline",
    "payment_authentication_failed",
    "unknown_failure",
})

# Empirical free-digit model under a prefix (only if enough support).
DIGIT_MODEL_MIN_SAMPLES = 12
DIGIT_MODEL_MAX_DEPTH = 4            # bias at most this many free digits
DIGIT_MODEL_LAPLACE_ALPHA = 1.0

# FIX #3: Conditional digit model. Contexts with insufficient weighted support
# are intentionally omitted so sampling falls back to the position model.
DIGIT_MODEL_MARKOV_ORDER = 2
DIGIT_MODEL_MARKOV_MIN_SUPPORT = 5

# FIX #1: Model-quality gates. Callers may override any threshold through the
# ``thresholds`` argument of ``audit_model_quality``.
# These gates are calibrated for the newer chronological holdout audit. They
# are intentionally distinct from in-sample goodness-of-fit expectations.
MODEL_AUDIT_MAX_MEAN_PREFIX_KL_DIVERGENCE = 0.65
MODEL_AUDIT_MAX_MEAN_DIGIT_REDUCED_CHI_SQUARE = 9.0
MODEL_AUDIT_MAX_MEAN_ADJACENT_PAIR_KL_DIVERGENCE = 1.50
MODEL_AUDIT_MAX_ROUTE_DIGIT_REDUCED_CHI_SQUARE = 15.0
MODEL_AUDIT_MAX_ROUTE_ADJACENT_PAIR_KL_DIVERGENCE = 3.0
MODEL_AUDIT_MIN_PREFIX_COVERAGE_RATIO = 0.10
MODEL_AUDIT_MIN_ROUTE_REFERENCE_COVERAGE_RATIO = 0.95
MODEL_AUDIT_MIN_REFERENCE_PREFIX_RECALL_RATIO = 0.10
MODEL_AUDIT_SMOOTHING_ALPHA = 0.50
MODEL_AUDIT_THRESHOLD_PROFILE = "holdout-v2-operational-heuristic"
# ``None`` means the profile binds to the requested plan budget at runtime.
MODEL_AUDIT_THRESHOLD_PROFILE_BATCH_SIZE: int | None = None
MODEL_AUDIT_THRESHOLD_PROFILE_MIN_REFERENCE_EVENTS = 20
MODEL_VALIDATION_FRACTION = 0.20
MODEL_VALIDATION_MIN_EVENTS = 20
MODEL_VALIDATION_MIN_UNIQUE_ROWS = 20
MODEL_TRAINING_MIN_EVENTS = 50
MODEL_TRAINING_MIN_UNIQUE_ROWS = 20
REQUIRE_MODEL_QUALITY_PASS = True

# The baseline is diagnostic work, not part of normal materialization. When it
# is enabled, multiple paired trials are required so one random batch is not
# presented as stable evidence of improvement.
ENABLE_MODEL_COMPARISON = False
MODEL_COMPARISON_TRIALS = 5

# Tolerance is used only for floating-point equality and invariant checks.
APPORTIONMENT_EPSILON = 1e-9

# Positive-event parsing accepts every representable MM/YY year. Generation
# and output audit remain restricted to the configured 2027-2029 window.
DATE_PRIOR_PSEUDOCOUNT = 0.35
SUCCESS_LOG_YEAR_MIN = 2000
SUCCESS_LOG_YEAR_MAX = 2099
EXPIRY_YEAR_MIN = 2027
EXPIRY_YEAR_MAX = 2029
_MAX_EXACT_FLOAT_INTEGER = 1 << 53


class InsufficientDataError(RuntimeError):
    """Raised before planning when training or validation evidence is unusable."""


# =====================================================================
# 2. ROBUST I/O & PARSING
# =====================================================================
def read_stable_lines(
    file_path: str | Path,
    *,
    stability_attempts: int = READ_STABILITY_ATTEMPTS,
) -> list[str]:
    """Read a size/mtime-stable snapshot and retain a complete final line.

    A missing file is the documented cold-start state. Other I/O failures are
    surfaced instead of being silently reclassified as an empty log. A final
    line does not need a newline; downstream syntax validation decides whether
    that line is complete.
    """
    if type(stability_attempts) is not int or stability_attempts <= 0:
        raise ValueError("stability_attempts must be a positive integer")
    path = Path(file_path)
    for _attempt in range(stability_attempts):
        try:
            before = path.stat()
            data = path.read_bytes()
            after = path.stat()
        except FileNotFoundError:
            return []
        except OSError as exc:
            raise OSError(f"could not read event log snapshot {path}") from exc
        if (
            before.st_size == after.st_size == len(data)
            and before.st_mtime_ns == after.st_mtime_ns
        ):
            return data.decode("utf-8", errors="replace").splitlines()
    raise RuntimeError(
        f"event log changed during {stability_attempts} snapshot attempts: {path}"
    )


def _is_ascii_digits(value: object) -> bool:
    return (
        type(value) is str
        and bool(value)
        and value.isascii()
        and value.isdigit()
    )


def luhn_check_digit(partial: str) -> str:
    if not _is_ascii_digits(partial):
        raise ValueError("Luhn input must be a non-empty ASCII digit string")

    digits = [ord(ch) - 48 for ch in partial]
    for index in range(len(digits) - 1, -1, -2):
        doubled = digits[index] * 2
        digits[index] = doubled - 9 if doubled > 9 else doubled
    return str((10 - (sum(digits) % 10)) % 10)


def luhn_is_valid(number: str) -> bool:
    if not _is_ascii_digits(number) or len(number) < 2:
        return False

    total = 0
    parity = len(number) % 2
    for index, char in enumerate(number):
        digit = ord(char) - 48
        if index % 2 == parity:
            digit *= 2
            if digit > 9:
                digit -= 9
        total += digit
    return total % 10 == 0


def is_valid_batch_date(
    batch_date: str,
    *,
    min_year: int = EXPIRY_YEAR_MIN,
    max_year: int = EXPIRY_YEAR_MAX,
) -> bool:
    if (
        type(batch_date) is not str
        or len(batch_date) != 5
        or batch_date[2] != "/"
    ):
        return False
    month_text, year_text = batch_date[:2], batch_date[3:]
    if not (_is_ascii_digits(month_text) and _is_ascii_digits(year_text)):
        return False
    month = int(month_text)
    full_year = 2000 + int(year_text)
    return 1 <= month <= 12 and min_year <= full_year <= max_year


@dataclass(frozen=True, slots=True)
class AttemptEvent:
    event_sequence: int
    attempt_id: str
    request_id: str | None
    occurred_at: str
    outcome: str
    failure_class: str | None
    counts_as_failure: bool
    route_length: int
    route_prefix: str
    expiry: str
    credential_token: str
    source: str

    @property
    def route_key(self) -> tuple[int, str]:
        return self.route_length, self.route_prefix


def parse_attempt_event_line(line: str) -> AttemptEvent:
    """Parse one trusted native-host JSONL event without accepting PAN data."""
    if type(line) is not str or not line.strip():
        raise ValueError("attempt event line must be a non-empty string")
    try:
        payload = json.loads(line)
    except (json.JSONDecodeError, TypeError) as exc:
        raise ValueError("attempt event line is not valid JSON") from exc
    if type(payload) is not dict:
        raise ValueError("attempt event must be a JSON object")
    if type(payload.get("schema_version")) is not int or payload.get("schema_version") != 1:
        raise ValueError("attempt event schema_version must be 1")

    sequence = payload.get("event_sequence")
    if type(sequence) is not int or sequence <= 0:
        raise ValueError("attempt event_sequence must be a positive integer")
    attempt_id = payload.get("attempt_id")
    if attempt_id != f"att-{sequence:06d}":
        raise ValueError("attempt_id does not match event_sequence")
    request_id = payload.get("request_id")
    if request_id is not None and (
        type(request_id) is not str
        or not re.fullmatch(r"f9-[A-Za-z0-9._:-]{8,120}", request_id)
    ):
        raise ValueError("attempt request_id is invalid")

    occurred_at = payload.get("occurred_at")
    if type(occurred_at) is not str:
        raise ValueError("attempt occurred_at must be a string")
    try:
        occurred = datetime.fromisoformat(occurred_at.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("attempt occurred_at is not ISO-8601") from exc
    if occurred.tzinfo is None or occurred.utcoffset() is None:
        raise ValueError("attempt occurred_at must contain a UTC offset")

    outcome = payload.get("outcome")
    failure_class = payload.get("failure_class")
    failure_reason = payload.get("failure_reason_raw")
    counts_as_failure = payload.get("counts_as_failure")
    if outcome == "success":
        if (
            failure_class is not None
            or failure_reason is not None
            or counts_as_failure is not False
        ):
            raise ValueError("success attempt has inconsistent failure fields")
    elif outcome == "failure":
        if (
            type(failure_class) is not str
            or failure_class not in ATTEMPT_FAILURE_CLASSES
            or type(failure_reason) is not str
            or not failure_reason.strip()
            or counts_as_failure is not True
        ):
            raise ValueError("failure attempt has invalid failure fields")
        if re.search(
            r"(?<![0-9])(?:[0-9][ -]?){12,19}(?![0-9])",
            failure_reason,
        ):
            raise ValueError("failure_reason_raw must not contain a PAN")
    else:
        raise ValueError("attempt outcome must be success or failure")

    route_length = payload.get("route_length")
    route_prefix = payload.get("route_prefix")
    if (
        type(route_length) is not int
        or route_length not in ROUTING_LENGTH_CANDIDATES
        or not _is_ascii_digits(route_prefix)
        or len(route_prefix) != route_length
    ):
        raise ValueError("attempt route key is invalid")
    expiry = payload.get("expiry")
    if not is_valid_batch_date(
        expiry,
        min_year=SUCCESS_LOG_YEAR_MIN,
        max_year=SUCCESS_LOG_YEAR_MAX,
    ):
        raise ValueError("attempt expiry is invalid")
    credential_token = payload.get("credential_token")
    if (
        type(credential_token) is not str
        or not re.fullmatch(r"hmac-sha256:v1:[0-9a-f]{64}", credential_token)
        or payload.get("token_key_version") != "v1"
    ):
        raise ValueError("attempt credential token is invalid")
    source = payload.get("source")
    if source != "live_attempt":
        raise ValueError("attempt source must be live_attempt")

    return AttemptEvent(
        event_sequence=sequence,
        attempt_id=attempt_id,
        request_id=request_id,
        occurred_at=occurred_at,
        outcome=outcome,
        failure_class=failure_class,
        counts_as_failure=counts_as_failure,
        route_length=route_length,
        route_prefix=route_prefix,
        expiry=expiry,
        credential_token=credential_token,
        source=source,
    )


def read_stable_attempt_events(
    file_path: str | Path,
    *,
    stability_attempts: int = READ_STABILITY_ATTEMPTS,
    max_valid_events: int | None = None,
) -> list[AttemptEvent]:
    """Validate the whole ordered JSONL stream while retaining a bounded tail."""
    if type(stability_attempts) is not int or stability_attempts <= 0:
        raise ValueError("stability_attempts must be a positive integer")
    if max_valid_events is not None and (
        type(max_valid_events) is not int or max_valid_events <= 0
    ):
        raise ValueError("max_valid_events must be a positive integer or None")
    path = Path(file_path)
    for _attempt in range(stability_attempts):
        parsed: deque[AttemptEvent] = deque(maxlen=max_valid_events)
        parse_error: Exception | None = None
        previous_sequence = 0
        credential_tokens: set[str] = set()
        try:
            before = path.stat()
            with path.open("r", encoding="utf-8", errors="strict") as handle:
                for line_number, line in enumerate(handle, start=1):
                    if not line.strip():
                        continue
                    try:
                        event = parse_attempt_event_line(line)
                        if event.event_sequence <= previous_sequence:
                            raise ValueError("event_sequence must be strictly increasing")
                        credential_tokens.add(event.credential_token)
                        if len(credential_tokens) > ATTEMPT_EVENT_MAX_UNIQUE_CREDENTIALS:
                            raise ValueError("attempt event credential inventory exceeds limit")
                        previous_sequence = event.event_sequence
                        parsed.append(event)
                    except (ValueError, UnicodeError) as exc:
                        parse_error = ValueError(
                            f"invalid attempt event at line {line_number}: {exc}"
                        )
                        break
            after = path.stat()
        except FileNotFoundError:
            return []
        except OSError as exc:
            raise OSError(f"could not read attempt event snapshot {path}") from exc
        if before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns:
            continue
        if parse_error is not None:
            raise parse_error
        return list(parsed)
    raise RuntimeError(
        f"attempt event log changed during {stability_attempts} snapshot attempts: {path}"
    )


def load_attempt_events(
    file_path: str | Path,
    *,
    recency_mode: str = RECENCY_MODE,
    halflife_events: float | None = RECENCY_HALFLIFE_EVENTS,
    max_age_halflives: float | None = RECENCY_MAX_EVENT_AGE_HALFLIVES,
) -> list[AttemptEvent]:
    if recency_mode not in {"normalized", "fixed_events"}:
        raise ValueError("recency_mode must be 'normalized' or 'fixed_events'")
    max_valid_events = _maximum_retained_events(
        recency_mode, halflife_events, max_age_halflives
    )
    return read_stable_attempt_events(
        file_path,
        max_valid_events=max_valid_events,
    )


def parse_success_log_line(line: str) -> tuple[str, str] | None:
    if type(line) is not str:
        return None
    parts = line.strip().split()
    if len(parts) != 5:
        return None
    bin_parts, batch_date = parts[:4], parts[4]
    if not all(_is_ascii_digits(part) and len(part) == 4 for part in bin_parts):
        return None

    card_number = "".join(bin_parts)
    if len(card_number) != TOTAL_CARD_LENGTH or not luhn_is_valid(card_number):
        return None
    if not is_valid_batch_date(
        batch_date,
        min_year=SUCCESS_LOG_YEAR_MIN,
        max_year=SUCCESS_LOG_YEAR_MAX,
    ):
        return None

    return card_number, batch_date


def _maximum_retained_events(
    recency_mode: str,
    halflife_events: float | None,
    max_age_halflives: float | None,
) -> int | None:
    if max_age_halflives is None or recency_mode != "fixed_events":
        return None
    if halflife_events is None:
        raise ValueError("fixed_events recency requires halflife_events")
    try:
        half_life = float(halflife_events)
        half_lives = float(max_age_halflives)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("recency retention inputs must be representable as floats") from exc
    if (
        not math.isfinite(half_life)
        or not math.isfinite(half_lives)
        or half_life <= 0.0
        or half_lives <= 0.0
    ):
        raise ValueError("recency retention inputs must be finite and positive")
    return max(1, int(math.ceil(half_life * half_lives)))


def read_stable_success_events(
    file_path: str | Path,
    *,
    stability_attempts: int = READ_STABILITY_ATTEMPTS,
    max_valid_events: int | None = None,
) -> list[tuple[str, str]]:
    """Stream a stable event-log snapshot while retaining a bounded valid tail."""
    if type(stability_attempts) is not int or stability_attempts <= 0:
        raise ValueError("stability_attempts must be a positive integer")
    if max_valid_events is not None and (
        type(max_valid_events) is not int or max_valid_events <= 0
    ):
        raise ValueError("max_valid_events must be a positive integer or None")
    path = Path(file_path)
    for _attempt in range(stability_attempts):
        try:
            before = path.stat()
            parsed = deque(maxlen=max_valid_events)
            with path.open("r", encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    item = parse_success_log_line(line)
                    if item is not None:
                        parsed.append(item)
            after = path.stat()
        except FileNotFoundError:
            return []
        except OSError as exc:
            raise OSError(f"could not read event log snapshot {path}") from exc
        if before.st_size == after.st_size and before.st_mtime_ns == after.st_mtime_ns:
            return list(parsed)
    raise RuntimeError(
        f"event log changed during {stability_attempts} snapshot attempts: {path}"
    )


def extract_prefixes(full_card: str, lengths: tuple[int, ...]) -> list[str]:
    return [full_card[:length] for length in lengths if length <= len(full_card)]


def recency_weight(
    observation_index: int,
    observation_count: int,
    halflife_fraction: float = RECENCY_HALFLIFE_FRACTION,
) -> float:
    """Decay by normalized valid-observation order; newest observation is 1."""
    if type(observation_index) is not int or type(observation_count) is not int:
        raise ValueError("observation index and count must be integers")
    if observation_count <= 0 or not 0 <= observation_index < observation_count:
        raise ValueError("observation index is outside the normalized sequence")
    if not math.isfinite(halflife_fraction) or halflife_fraction <= 0:
        raise ValueError("halflife_fraction must be finite and positive")
    if observation_count == 1:
        return 1.0

    normalized_age = (
        observation_count - 1 - observation_index
    ) / (observation_count - 1)
    return math.exp2(-normalized_age / halflife_fraction)


def event_age_recency_weight(
    observation_index: int,
    observation_count: int,
    halflife_events: float,
) -> float:
    """Decay by a fixed number of valid events; newest observation is 1."""
    if type(observation_index) is not int or type(observation_count) is not int:
        raise ValueError("observation index and count must be integers")
    if observation_count <= 0 or not 0 <= observation_index < observation_count:
        raise ValueError("observation index is outside the event sequence")
    try:
        half_life = float(halflife_events)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("halflife_events must be representable as a float") from exc
    if not math.isfinite(half_life) or half_life <= 0:
        raise ValueError("halflife_events must be finite and positive")
    event_age = observation_count - 1 - observation_index
    return math.exp2(-event_age / half_life)


def _validated_observation_weights(
    observations: Sequence[tuple[str, str, float]],
) -> list[float]:
    weights: list[float] = []
    for index, observation in enumerate(observations):
        if not isinstance(observation, Sequence) or len(observation) != 3:
            raise ValueError(f"observation[{index}] must be a three-item sequence")
        try:
            weight = float(observation[2])
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(
                f"observation[{index}] weight is not representable as a float"
            ) from exc
        if not math.isfinite(weight) or weight < 0:
            raise ValueError(
                f"observation[{index}] weight must be finite and non-negative"
            )
        weights.append(weight)
    return weights


def discounted_observation_mass(
    observations: Sequence[tuple[str, str, float]],
) -> float:
    """Return the recency-discounted positive-event mass ``sum(weights)``."""
    weights = _validated_observation_weights(observations)
    try:
        total = math.fsum(weights)
    except OverflowError as exc:
        raise ValueError("discounted observation mass exceeds binary64") from exc
    if not math.isfinite(total):
        raise ValueError("discounted observation mass must be finite")
    return total


def statistical_effective_sample_size(
    observations: Sequence[tuple[str, str, float]],
) -> float:
    """Return Kish's weighted-sample ESS: ``(sum w)^2 / sum(w^2)``.

    This variance-equivalent quantity is reported separately from discounted
    mass. It does not correct dependence, selection bias, or missing exposure
    data. Empty and all-zero weight sequences have ESS 0.
    """
    weights = _validated_observation_weights(observations)
    if not weights:
        return 0.0
    scale = max(weights)
    if scale == 0.0:
        return 0.0
    scaled = [weight / scale for weight in weights]
    sum_weights = math.fsum(scaled)
    sum_squared_weights = math.fsum(weight * weight for weight in scaled)
    if sum_squared_weights <= 0.0 or not math.isfinite(sum_squared_weights):
        raise ValueError("statistical ESS denominator must be finite and positive")
    result = sum_weights * (sum_weights / sum_squared_weights)
    if not math.isfinite(result):
        raise ValueError("statistical ESS exceeds binary64")
    return min(float(len(weights)), result)


def effective_sample_size(
    observations: Sequence[tuple[str, str, float]],
) -> float:
    """Compatibility alias for :func:`discounted_observation_mass`.

    Historically this function returned ``sum(weights)`` under an ESS name.
    It intentionally preserves that behavior for callers; new code must use
    ``discounted_observation_mass`` or ``statistical_effective_sample_size``
    according to the intended quantity.
    """
    return discounted_observation_mass(observations)


def _nonnegative_integer_count(name: str, value: object) -> int:
    if type(value) is not int or value < 0:
        raise ValueError(f"{name} must be a non-negative built-in integer")
    return value


@dataclass(frozen=True, slots=True)
class BetaBernoulliPosterior:
    """Valid Bernoulli posterior when successes and failures are observed."""

    alpha: float
    beta: float
    successes: int
    failures: int

    def __post_init__(self) -> None:
        _nonnegative_integer_count("successes", self.successes)
        _nonnegative_integer_count("failures", self.failures)
        if (
            type(self.alpha) not in (int, float)
            or type(self.beta) not in (int, float)
            or not math.isfinite(self.alpha)
            or not math.isfinite(self.beta)
            or self.alpha <= 0.0
            or self.beta <= 0.0
            or self.alpha <= self.successes
            or self.beta <= self.failures
            or not math.isfinite(self.alpha + self.beta)
        ):
            raise ValueError(
                "Beta posterior parameters must imply positive finite priors"
            )

    @property
    def predictive_success_probability(self) -> float:
        return self.alpha / (self.alpha + self.beta)

    @property
    def variance(self) -> float:
        total = self.alpha + self.beta
        mean = self.alpha / total
        return mean * (1.0 - mean) / (total + 1.0)

    def sample_success_probability(self, rng: random.Random) -> float:
        return rng.betavariate(self.alpha, self.beta)


def beta_bernoulli_posterior(
    successes: int,
    failures: int,
    *,
    alpha_prior: float = 1.0,
    beta_prior: float = 1.0,
) -> BetaBernoulliPosterior:
    """Update a Beta prior using explicit full-feedback Bernoulli counts."""
    success_count = _nonnegative_integer_count("successes", successes)
    failure_count = _nonnegative_integer_count("failures", failures)
    try:
        alpha0 = float(alpha_prior)
        beta0 = float(beta_prior)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("Beta prior parameters must be representable as floats") from exc
    if (
        not math.isfinite(alpha0)
        or not math.isfinite(beta0)
        or alpha0 <= 0.0
        or beta0 <= 0.0
    ):
        raise ValueError("Beta prior parameters must be finite and positive")
    alpha = alpha0 + success_count
    beta = beta0 + failure_count
    if (
        not math.isfinite(alpha)
        or not math.isfinite(beta)
        or not math.isfinite(alpha + beta)
    ):
        raise ValueError("Beta posterior parameters exceed binary64")
    return BetaBernoulliPosterior(alpha, beta, success_count, failure_count)


def bernoulli_ucb1_index(
    successes: int,
    pull_count: int,
    total_pulls: int,
) -> float:
    """Return the standard UCB1 index for observed bounded Bernoulli rewards."""
    success_count = _nonnegative_integer_count("successes", successes)
    pulls = _nonnegative_integer_count("pull_count", pull_count)
    total = _nonnegative_integer_count("total_pulls", total_pulls)
    if total <= 0:
        raise ValueError("total_pulls must be positive")
    if success_count > pulls:
        raise ValueError("successes cannot exceed pull_count")
    if pulls > total:
        raise ValueError("pull_count cannot exceed total_pulls")
    if pulls == 0:
        return math.inf
    return success_count / pulls + math.sqrt(2.0 * math.log(total) / pulls)


def load_success_observations(
    file_path: str | Path,
    *,
    recency_mode: str = RECENCY_MODE,
    halflife_events: float | None = RECENCY_HALFLIFE_EVENTS,
    deduplicate_exact_rows: bool = False,
    model_year_range: tuple[int, int] | None = None,
    max_age_halflives: float | None = RECENCY_MAX_EVENT_AGE_HALFLIVES,
) -> tuple[list[tuple[str, str, float]], Counter]:
    """
    Returns:
      observations: list of (card, date, weight) oldest→newest
      date_weights: Counter-like weighted dates
    """
    if recency_mode not in {"normalized", "fixed_events"}:
        raise ValueError("recency_mode must be 'normalized' or 'fixed_events'")
    if recency_mode == "fixed_events" and halflife_events is None:
        raise ValueError("fixed_events recency requires halflife_events")
    if type(deduplicate_exact_rows) is not bool:
        raise ValueError("deduplicate_exact_rows must be a boolean")
    if model_year_range is not None:
        if (
            type(model_year_range) is not tuple
            or len(model_year_range) != 2
            or any(type(year) is not int for year in model_year_range)
            or model_year_range[0] > model_year_range[1]
        ):
            raise ValueError("model_year_range must be an ordered pair of integers")

    max_valid_events = _maximum_retained_events(
        recency_mode, halflife_events, max_age_halflives
    )
    loaded_events = read_stable_success_events(
        file_path, max_valid_events=max_valid_events
    )
    parsed: list[tuple[str, str]] = []
    seen_rows: set[tuple[str, str]] = set()
    for item in loaded_events:
        if model_year_range is not None:
            full_year = 2000 + int(item[1][3:])
            if not model_year_range[0] <= full_year <= model_year_range[1]:
                continue
        if deduplicate_exact_rows:
            if item in seen_rows:
                continue
            seen_rows.add(item)
        parsed.append(item)

    n = len(parsed)
    observations: list[tuple[str, str, float]] = []
    date_weights: Counter = Counter()
    for index, (card, date) in enumerate(parsed):
        if recency_mode == "normalized":
            weight = recency_weight(index, n)
        else:
            weight = event_age_recency_weight(index, n, halflife_events)
        observations.append((card, date, weight))
        date_weights[date] += weight
    return observations, date_weights


def apply_attempt_route_feedback(
    grouped_counts: Mapping[int, Sequence[tuple[str, float]]],
    events: Sequence[AttemptEvent],
    *,
    recency_mode: str = RECENCY_MODE,
    halflife_events: float | None = RECENCY_HALFLIFE_EVENTS,
    prior_strength: float = ATTEMPT_ROUTE_PRIOR_STRENGTH,
    minimum_multiplier: float = ATTEMPT_ROUTE_MIN_MULTIPLIER,
    maximum_multiplier: float = ATTEMPT_ROUTE_MAX_MULTIPLIER,
) -> tuple[dict[int, list[tuple[str, float]]], dict[str, object]]:
    """Reweight selected exact routes with bounded PAN-free full feedback.

    Total positive evidence is conserved. Empty/missing attempt data therefore
    returns the exact positive-only masses used by the previous version.
    """
    if recency_mode not in {"normalized", "fixed_events"}:
        raise ValueError("recency_mode must be 'normalized' or 'fixed_events'")
    if recency_mode == "fixed_events" and halflife_events is None:
        raise ValueError("fixed_events recency requires halflife_events")
    try:
        prior = float(prior_strength)
        lower = float(minimum_multiplier)
        upper = float(maximum_multiplier)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("attempt feedback controls must be representable as floats") from exc
    if (
        not math.isfinite(prior)
        or prior <= 0.0
        or not math.isfinite(lower)
        or not math.isfinite(upper)
        or lower <= 0.0
        or upper < lower
    ):
        raise ValueError("attempt feedback controls are invalid")

    copied: dict[int, list[tuple[str, float]]] = {}
    selected_keys: set[tuple[int, str]] = set()
    original_mass_rows: list[float] = []
    for length in ROUTING_LENGTH_CANDIDATES:
        pairs = grouped_counts.get(length)
        if pairs is None:
            raise ValueError(f"grouped_counts is missing L{length}")
        copied[length] = []
        for prefix, raw_mass in pairs:
            try:
                mass = float(raw_mass)
            except (TypeError, ValueError, OverflowError) as exc:
                raise ValueError("grouped route mass is not representable") from exc
            key = (length, prefix)
            if (
                key in selected_keys
                or not _is_ascii_digits(prefix)
                or len(prefix) != length
                or not math.isfinite(mass)
                or mass < 0.0
            ):
                raise ValueError(f"invalid grouped route {key!r}")
            selected_keys.add(key)
            original_mass_rows.append(mass)
            copied[length].append((prefix, mass))

    raw_event_rows = list(events)
    if any(not isinstance(event, AttemptEvent) for event in raw_event_rows):
        raise ValueError("events must contain AttemptEvent values")
    if not raw_event_rows:
        return copied, {
            "applied": False,
            "raw_event_count": 0,
            "event_count": 0,
            "duplicate_credential_events": 0,
            "deduplicated_event_count": 0,
            "success_count": 0,
            "failure_count": 0,
            "matched_event_count": 0,
            "ignored_event_count": 0,
            "weighted_success_mass": 0.0,
            "weighted_failure_mass": 0.0,
            "global_success_probability": None,
            "route_feedback": (),
        }

    # Every durable JSONL row is one attempt. Reusing the same credential or
    # assigning it to another route in a later run must not erase evidence.
    event_rows = sorted(raw_event_rows, key=lambda event: event.event_sequence)
    duplicate_credential_events = 0

    count = len(event_rows)
    stats: dict[tuple[int, str], dict[str, float | int]] = defaultdict(
        lambda: {
            "success_mass": 0.0,
            "failure_mass": 0.0,
            "success_count": 0,
            "failure_count": 0,
        }
    )
    weighted_success = 0.0
    weighted_failure = 0.0
    success_count = 0
    failure_count = 0
    for index, event in enumerate(event_rows):
        weight = (
            recency_weight(index, count)
            if recency_mode == "normalized"
            else event_age_recency_weight(index, count, halflife_events)
        )
        row = stats[event.route_key]
        if event.outcome == "success":
            weighted_success += weight
            success_count += 1
            row["success_mass"] = float(row["success_mass"]) + weight
            row["success_count"] = int(row["success_count"]) + 1
        elif event.counts_as_failure:
            weighted_failure += weight
            failure_count += 1
            row["failure_mass"] = float(row["failure_mass"]) + weight
            row["failure_count"] = int(row["failure_count"]) + 1

    total_feedback_mass = weighted_success + weighted_failure
    if not math.isfinite(total_feedback_mass) or total_feedback_mass <= 0.0:
        return copied, {
            "applied": False,
            "raw_event_count": len(raw_event_rows),
            "event_count": count,
            "duplicate_credential_events": duplicate_credential_events,
            "deduplicated_event_count": 0,
            "success_count": success_count,
            "failure_count": failure_count,
            "matched_event_count": 0,
            "ignored_event_count": count,
            "weighted_success_mass": weighted_success,
            "weighted_failure_mass": weighted_failure,
            "global_success_probability": None,
            "route_feedback": (),
        }

    global_probability = (1.0 + weighted_success) / (2.0 + total_feedback_mass)
    multipliers: dict[tuple[int, str], float] = {}
    route_feedback: list[dict[str, object]] = []
    for key in sorted(selected_keys):
        row = stats.get(key)
        if row is None:
            multiplier = 1.0
        else:
            route_success = float(row["success_mass"])
            route_failure = float(row["failure_mass"])
            route_probability = (
                prior * global_probability + route_success
            ) / (prior + route_success + route_failure)
            multiplier = max(
                lower,
                min(upper, route_probability / global_probability),
            )
            route_feedback.append({
                "route_length": key[0],
                "route_prefix": key[1],
                "success_count": int(row["success_count"]),
                "failure_count": int(row["failure_count"]),
                "success_mass": route_success,
                "failure_mass": route_failure,
                "multiplier": multiplier,
            })
        multipliers[key] = multiplier

    original_total = math.fsum(original_mass_rows)
    matched_event_count = sum(
        int(row["success_count"]) + int(row["failure_count"])
        for key, row in stats.items()
        if key in selected_keys
    )
    if original_total <= 0.0:
        return copied, {
            "applied": False,
            "raw_event_count": len(raw_event_rows),
            "event_count": count,
            "duplicate_credential_events": duplicate_credential_events,
            "deduplicated_event_count": 0,
            "success_count": success_count,
            "failure_count": failure_count,
            "matched_event_count": matched_event_count,
            "ignored_event_count": count - matched_event_count,
            "weighted_success_mass": weighted_success,
            "weighted_failure_mass": weighted_failure,
            "global_success_probability": global_probability,
            "route_feedback": tuple(route_feedback),
        }

    raw_total = math.fsum(
        mass * multipliers[(length, prefix)]
        for length, pairs in copied.items()
        for prefix, mass in pairs
    )
    if not math.isfinite(raw_total) or raw_total <= 0.0:
        raise ValueError("attempt-adjusted routing mass is invalid")
    scale = original_total / raw_total
    adjusted = {
        length: [
            (prefix, mass * multipliers[(length, prefix)] * scale)
            for prefix, mass in pairs
        ]
        for length, pairs in copied.items()
    }
    adjusted_total = math.fsum(
        mass for pairs in adjusted.values() for _prefix, mass in pairs
    )
    if not math.isclose(adjusted_total, original_total, rel_tol=1e-12, abs_tol=1e-12):
        raise RuntimeError("attempt feedback did not conserve positive evidence")
    applied = any(
        not math.isclose(
            dict(copied[length])[prefix],
            mass,
            rel_tol=1e-12,
            abs_tol=1e-12,
        )
        for length, pairs in adjusted.items()
        for prefix, mass in pairs
    )
    return adjusted, {
        "applied": applied,
        "raw_event_count": len(raw_event_rows),
        "event_count": count,
        "duplicate_credential_events": duplicate_credential_events,
        "deduplicated_event_count": 0,
        "success_count": success_count,
        "failure_count": failure_count,
        "matched_event_count": matched_event_count,
        "ignored_event_count": count - matched_event_count,
        "weighted_success_mass": weighted_success,
        "weighted_failure_mass": weighted_failure,
        "global_success_probability": global_probability,
        "route_feedback": tuple(route_feedback),
    }


def reweight_observations(
    observations: Sequence[tuple[str, str, float]],
    *,
    recency_mode: str = RECENCY_MODE,
    halflife_events: float | None = RECENCY_HALFLIFE_EVENTS,
) -> list[tuple[str, str, float]]:
    """Rebase recency weights so the newest row in this subset has weight one."""
    if recency_mode not in {"normalized", "fixed_events"}:
        raise ValueError("recency_mode must be 'normalized' or 'fixed_events'")
    if recency_mode == "fixed_events" and halflife_events is None:
        raise ValueError("fixed_events recency requires halflife_events")
    rows = list(observations)
    _validated_observation_weights(rows)
    count = len(rows)
    rebased: list[tuple[str, str, float]] = []
    for index, (card, batch_date, _weight) in enumerate(rows):
        if recency_mode == "normalized":
            weight = recency_weight(index, count)
        else:
            weight = event_age_recency_weight(index, count, halflife_events)
        rebased.append((card, batch_date, weight))
    return rebased


def split_training_validation_observations(
    observations: Sequence[tuple[str, str, float]],
    *,
    validation_fraction: float = MODEL_VALIDATION_FRACTION,
    minimum_validation_events: int = MODEL_VALIDATION_MIN_EVENTS,
    minimum_training_events: int = MODEL_TRAINING_MIN_EVENTS,
    minimum_validation_unique_rows: int = MODEL_VALIDATION_MIN_UNIQUE_ROWS,
    minimum_training_unique_rows: int = MODEL_TRAINING_MIN_UNIQUE_ROWS,
    duplicate_policy: str = MODEL_VALIDATION_DUPLICATE_POLICY,
    recency_mode: str = RECENCY_MODE,
    halflife_events: float | None = RECENCY_HALFLIFE_EVENTS,
) -> tuple[list[tuple[str, str, float]], list[tuple[str, str, float]]]:
    """Return an oldest-first training set and a card-disjoint newer holdout.

    Under the default policy, validation contains at most one row per card and
    no card identifier that appears in training, even when the expiry differs.
    """
    try:
        fraction = float(validation_fraction)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(
            "validation_fraction must be representable as a float"
        ) from exc
    if not math.isfinite(fraction) or not 0.0 < fraction < 1.0:
        raise ValueError("validation_fraction must be finite and in (0, 1)")
    integer_minimums = {
        "minimum_validation_events": minimum_validation_events,
        "minimum_training_events": minimum_training_events,
        "minimum_validation_unique_rows": minimum_validation_unique_rows,
        "minimum_training_unique_rows": minimum_training_unique_rows,
    }
    if any(type(value) is not int or value <= 0 for value in integer_minimums.values()):
        raise ValueError("split minimums must be positive integers")
    if duplicate_policy not in {
        "allow_overlap",
        "exclude_seen",
        "exclude_seen_cards",
    }:
        raise ValueError(
            "duplicate_policy must be 'allow_overlap' or 'exclude_seen_cards'"
        )

    rows = list(observations)
    _validated_observation_weights(rows)
    if len(rows) < minimum_training_events + minimum_validation_events:
        raise InsufficientDataError(
            "not enough observations for the minimum training and validation sets"
        )
    requested_validation_count = max(
        minimum_validation_events,
        int(math.ceil(len(rows) * fraction)),
    )
    validation_count = min(
        requested_validation_count,
        len(rows) - minimum_training_events,
    )
    training_rows = rows[:-validation_count]
    validation_rows = rows[-validation_count:]
    if duplicate_policy in {"exclude_seen", "exclude_seen_cards"}:
        # Card identity, not (card, date), is the independence boundary. A card
        # observed with a different expiry date must not leak into validation.
        training_keys = {card for card, _batch_date, _weight in training_rows}
        seen_validation: set[str] = set()
        unique_validation_reversed: list[tuple[str, str, float]] = []
        for row in reversed(validation_rows):
            key = row[0]
            if key in training_keys or key in seen_validation:
                continue
            seen_validation.add(key)
            unique_validation_reversed.append(row)
        validation_rows = list(reversed(unique_validation_reversed))

    training_unique = len(
        {card for card, _batch_date, _weight in training_rows}
    )
    validation_unique = len(
        {card for card, _batch_date, _weight in validation_rows}
    )
    if (
        len(training_rows) < minimum_training_events
        or training_unique < minimum_training_unique_rows
        or len(validation_rows) < minimum_validation_events
        or validation_unique < minimum_validation_unique_rows
    ):
        raise InsufficientDataError(
            "observation split does not meet independent-information minimums: "
            f"training={len(training_rows)}/{training_unique} unique cards, "
            f"validation={len(validation_rows)}/{validation_unique} unique cards"
        )
    return (
        reweight_observations(
            training_rows,
            recency_mode=recency_mode,
            halflife_events=halflife_events,
        ),
        reweight_observations(
            validation_rows,
            recency_mode=recency_mode,
            halflife_events=halflife_events,
        ),
    )


def observation_date_weights(
    observations: Sequence[tuple[str, str, float]],
) -> Counter:
    """Aggregate date weights from the exact observations used for training."""
    weights = _validated_observation_weights(observations)
    result: Counter = Counter()
    for (_card, batch_date, _raw_weight), weight in zip(observations, weights):
        result[batch_date] += weight
    return result


def duplicate_observation_count(
    observations: Sequence[tuple[str, str, float]],
) -> int:
    """Count repeated card/date rows without guessing whether they are errors."""
    counts = Counter((card, batch_date) for card, batch_date, _weight in observations)
    return sum(count - 1 for count in counts.values() if count > 1)


# =====================================================================
# 3. POSITIVE-SUPPORT MULTI-LENGTH INVENTORY
# =====================================================================
def weighted_prefix_counts(
    observations: Sequence[tuple[str, str, float]],
    lengths: tuple[int, ...],
) -> dict[int, Counter]:
    if type(lengths) is not tuple or any(
        type(length) is not int or length <= 0 for length in lengths
    ):
        raise ValueError("lengths must be a tuple of positive integers")
    if len(set(lengths)) != len(lengths):
        raise ValueError("lengths must not contain duplicates")
    weights = _validated_observation_weights(observations)
    counts: dict[int, Counter] = {length: Counter() for length in lengths}
    for (card, _date, _raw_weight), weight in zip(observations, weights):
        for prefix in extract_prefixes(card, lengths):
            level_counts = counts[len(prefix)]
            next_mass = level_counts[prefix] + weight
            if not math.isfinite(next_mass):
                raise ValueError("prefix support mass exceeds binary64")
            level_counts[prefix] = next_mass
    return counts


def cold_start_prefixes(length: int, minimum_count: int = 0) -> list[str]:
    if type(length) is not int or length <= 0:
        raise ValueError("length must be a positive integer")
    if type(minimum_count) is not int or minimum_count < 0:
        raise ValueError("minimum_count must be a non-negative integer")

    sources = [
        "".join(ch for ch in raw if ch.isascii() and ch.isdigit())
        for raw in FALLBACK_BIN_POOL + SYNTHETIC_SAFE_BINS
    ]
    sources = [digits for digits in sources if digits]
    seeds = {
        digits[:length]
        for digits in sources
        if len(digits) >= length
    }

    # Derive deterministic synthetic children only from sources that can
    # actually vary. This avoids spending 10,000 no-op rounds when every source
    # is already at least as long as the requested prefix.
    expandable_sources = sorted(
        {digits for digits in sources if len(digits) < length},
        key=lambda value: (-len(value), value),
    )
    for digits in expandable_sources:
        missing = length - len(digits)
        variant_count = 10 ** missing
        variant = 0
        while len(seeds) < minimum_count and variant < variant_count:
            suffix = f"{variant:0{missing}d}"
            seeds.add(digits + suffix)
            variant += 1
        if len(seeds) >= minimum_count:
            break

    if len(seeds) < minimum_count:
        raise RuntimeError(
            f"could not construct {minimum_count} cold-start prefixes at L{length}"
        )
    return sorted(seeds)


def _rank_weighted_items_with_rotating_ties(
    items: Sequence[tuple[str, float]], allocation_epoch: int
) -> list[tuple[str, float]]:
    """Sort descending by score and rotate only inside exact-score tie groups."""
    if type(allocation_epoch) is not int or allocation_epoch < 0:
        raise ValueError("allocation_epoch must be a non-negative integer")
    ranked = sorted(items, key=lambda item: (-item[1], item[0]))
    result: list[tuple[str, float]] = []
    start = 0
    while start < len(ranked):
        end = start + 1
        while end < len(ranked) and ranked[end][1] == ranked[start][1]:
            end += 1
        group = ranked[start:end]
        if len(group) > 1:
            offset = allocation_epoch % len(group)
            group = group[offset:] + group[:offset]
        result.extend(group)
        start = end
    return result


def _top_weighted_items_with_rotating_ties(
    items: Sequence[tuple[str, float]],
    limit: int,
    allocation_epoch: int,
) -> list[tuple[str, float]]:
    """Select a small ranked prefix without sorting irrelevant lower scores."""
    if type(limit) is not int or limit < 0:
        raise ValueError("limit must be a non-negative integer")
    if limit == 0 or not items:
        return []
    if limit >= len(items):
        return _rank_weighted_items_with_rotating_ties(items, allocation_epoch)
    cutoff = heapq.nlargest(limit, (float(weight) for _key, weight in items))[-1]
    contenders = [item for item in items if float(item[1]) >= cutoff]
    return _rank_weighted_items_with_rotating_ties(
        contenders, allocation_epoch
    )[:limit]


def positive_support_exploration_score(
    positive_mass: float,
    total_positive_mass: float,
    candidate_count: int,
    prior_strength: float,
) -> float:
    """Return a positive-only ranking score with a rarity bonus.

    The first term is a smoothed share of logged positive mass. The second is
    a heuristic rarity bonus that uses positive support in its denominator.
    The result is neither a calibrated success probability nor UCB1/Bayes-UCB:
    no pull, exposure, failure, or posterior-quantile data are available.
    """
    if type(candidate_count) is not int or candidate_count <= 0:
        raise ValueError("candidate_count must be a positive integer")
    try:
        positive = float(positive_mass)
        total = float(total_positive_mass)
        prior = float(prior_strength)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("score inputs must be representable as floats") from exc
    if not math.isfinite(prior) or prior <= 0:
        raise ValueError("candidate_count and prior_strength must be positive")
    if (
        not math.isfinite(positive)
        or not math.isfinite(total)
        or positive < 0
        or total < 0
        or positive > total
    ):
        raise ValueError(
            "positive masses must be finite with 0 <= positive_mass "
            "<= total_positive_mass"
        )

    prior_per_prefix = prior / candidate_count
    smoothed_support_mass = positive + prior_per_prefix
    smoothed_total_mass = total + prior
    if (
        prior_per_prefix <= 0.0
        or not math.isfinite(smoothed_support_mass)
        or not math.isfinite(smoothed_total_mass)
    ):
        raise ValueError("score inputs exceed the supported binary64 range")
    smoothed_positive_share = smoothed_support_mass / smoothed_total_mass
    rarity_bonus = math.sqrt(
        2.0 * math.log1p(smoothed_total_mass) / smoothed_support_mass
    )
    score = smoothed_positive_share + rarity_bonus
    if not math.isfinite(score):
        raise ValueError("positive-support exploration score is not finite")
    return score


def bayesian_ucb1_index(
    success_mass: float,
    total_mass: float,
    candidate_count: int,
    prior_strength: float,
) -> float:
    """Compatibility alias for :func:`positive_support_exploration_score`.

    The historical name is retained for callers only; the formula has no UCB1
    or Bayes-UCB guarantee without exposure and reward observations.
    """
    return positive_support_exploration_score(
        success_mass, total_mass, candidate_count, prior_strength
    )


def multiresolution_positive_inventory(
    observations: Sequence[tuple[str, str, float]],
    *,
    allocation_epoch: int = 0,
    prior_strength: float = PRIOR_STRENGTH_MAX,
) -> dict[int, list[tuple[str, float]]]:
    """
    Build one bounded multi-resolution inventory containing L8 through L11.

    Dense levels reserve one slot selected by the positive-support exploration
    score. This is a routing heuristic, not a hierarchical likelihood or a
    confidence-bound bandit policy.
    """
    if type(allocation_epoch) is not int or allocation_epoch < 0:
        raise ValueError("allocation_epoch must be a non-negative integer")
    try:
        prior = float(prior_strength)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("prior_strength must be representable as a float") from exc
    if not math.isfinite(prior) or prior <= 0:
        raise ValueError("prior_strength must be finite and positive")
    if set(PREFIX_SLOTS_BY_LENGTH) != set(ROUTING_LENGTH_CANDIDATES):
        raise RuntimeError("prefix-slot configuration does not match routing lengths")
    if sum(PREFIX_SLOTS_BY_LENGTH.values()) != MAX_ELIGIBLE_PREFIXES:
        raise RuntimeError("prefix-slot configuration exceeds inventory contract")

    counts = weighted_prefix_counts(observations, PREFIX_LENGTHS)
    selected_by_len: dict[int, list[tuple[str, float]]] = {}

    for length in ROUTING_LENGTH_CANDIDATES:
        slot_count = PREFIX_SLOTS_BY_LENGTH[length]
        observed_counter = Counter(counts.get(length) or Counter())
        candidate_weights = {
            prefix: float(weight) for prefix, weight in observed_counter.items()
        }
        for prefix in cold_start_prefixes(length, minimum_count=slot_count):
            candidate_weights.setdefault(prefix, 0.0)

        explorer_slots = (
            1
            if slot_count >= 3 and len(candidate_weights) > slot_count
            else 0
        )
        winner_slots = slot_count - explorer_slots
        ranked_winners = _top_weighted_items_with_rotating_ties(
            list(candidate_weights.items()), slot_count, allocation_epoch
        )
        selected = ranked_winners[:winner_slots]
        chosen_prefixes = {prefix for prefix, _weight in selected}
        remaining = sorted(set(candidate_weights) - chosen_prefixes)

        if explorer_slots and remaining:
            try:
                total_mass = math.fsum(candidate_weights.values())
            except OverflowError as exc:
                raise ValueError("candidate support mass exceeds binary64") from exc
            if not math.isfinite(total_mass):
                raise ValueError("candidate support mass must be finite")
            candidate_count = len(candidate_weights)
            scored_remaining = [
                (
                    prefix,
                    positive_support_exploration_score(
                        candidate_weights[prefix],
                        total_mass,
                        candidate_count,
                        prior,
                    ),
                )
                for prefix in remaining
            ]
            ranked_explorers = _top_weighted_items_with_rotating_ties(
                scored_remaining, explorer_slots, allocation_epoch
            )
            selected.extend(
                (prefix, candidate_weights[prefix])
                for prefix, _score in ranked_explorers[:explorer_slots]
            )

        if len(selected) < slot_count:
            already_selected = {prefix for prefix, _weight in selected}
            selected.extend(
                (prefix, weight)
                for prefix, weight in ranked_winners
                if prefix not in already_selected
            )
            selected = selected[:slot_count]

        if len(selected) != slot_count:
            raise RuntimeError(f"could not fill the L{length} routing inventory")
        selected_by_len[length] = selected

    return selected_by_len


def hierarchical_success_inventory(
    observations: Sequence[tuple[str, str, float]],
    *,
    allocation_epoch: int = 0,
    prior_strength: float = PRIOR_STRENGTH_MAX,
) -> dict[int, list[tuple[str, float]]]:
    """Compatibility alias for :func:`multiresolution_positive_inventory`."""
    return multiresolution_positive_inventory(
        observations,
        allocation_epoch=allocation_epoch,
        prior_strength=prior_strength,
    )


def _normalized_resolution_evidence_weights(
    resolution_weights: Mapping[int, float],
) -> dict[int, float]:
    if not isinstance(resolution_weights, Mapping):
        raise ValueError("resolution_weights must be a mapping")
    expected = set(ROUTING_LENGTH_CANDIDATES)
    if set(resolution_weights) != expected:
        raise ValueError("resolution_weights must match routing lengths exactly")
    clean: dict[int, float] = {}
    for length in ROUTING_LENGTH_CANDIDATES:
        try:
            weight = float(resolution_weights[length])
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(
                f"resolution weight for L{length} is not representable as a float"
            ) from exc
        if not math.isfinite(weight) or weight <= 0.0:
            raise ValueError("resolution weights must be finite and positive")
        clean[length] = weight
    scale = max(clean.values())
    scaled = {length: weight / scale for length, weight in clean.items()}
    if any(value == 0.0 for value in scaled.values()):
        raise ValueError("resolution-weight dynamic range exceeds binary64")
    denominator = math.fsum(scaled.values())
    if not math.isfinite(denominator) or denominator <= 0.0:
        raise ValueError("resolution-weight normalization failed")
    normalized = {
        length: weight / denominator for length, weight in scaled.items()
    }
    if any(value <= 0.0 or not math.isfinite(value) for value in normalized.values()):
        raise ValueError("normalized resolution weight is invalid")
    return normalized


def partition_multiresolution_evidence(
    observations: Sequence[tuple[str, str, float]],
    selected_by_len: Mapping[int, Sequence[tuple[str, float]]],
    *,
    resolution_weights: Mapping[int, float] = RESOLUTION_EVIDENCE_WEIGHTS,
) -> tuple[dict[int, list[tuple[str, float]]], float, float]:
    """Split each event's evidence across resolutions without double counting.

    A fixed resolution distribution assigns fractional responsibility to each
    level, with responsibilities summing to one per observation. Contributions
    whose prefix is outside the selected inventory remain omitted rather than
    being redistributed to retained keys.
    """
    responsibilities = _normalized_resolution_evidence_weights(
        resolution_weights
    )
    weights = _validated_observation_weights(observations)
    selected_prefixes: dict[int, list[str]] = {}
    counts: dict[int, dict[str, float]] = {}
    for length in ROUTING_LENGTH_CANDIDATES:
        pairs = selected_by_len.get(length)
        if not pairs:
            raise ValueError(f"selected inventory is missing L{length}")
        prefixes: list[str] = []
        seen: set[str] = set()
        for prefix, _raw_weight in pairs:
            if (
                not _is_ascii_digits(prefix)
                or len(prefix) != length
                or prefix in seen
            ):
                raise ValueError(f"invalid or duplicate routing prefix {prefix!r}")
            seen.add(prefix)
            prefixes.append(prefix)
        selected_prefixes[length] = prefixes
        counts[length] = {prefix: 0.0 for prefix in prefixes}

    maximum_length = max(ROUTING_LENGTH_CANDIDATES)
    for index, ((card, _date, _raw_weight), weight) in enumerate(
        zip(observations, weights)
    ):
        if (
            not _is_ascii_digits(card)
            or len(card) < maximum_length
        ):
            raise ValueError(
                f"observation[{index}] identifier cannot supply all routing lengths"
            )
        for length in ROUTING_LENGTH_CANDIDATES:
            prefix = card[:length]
            if prefix not in counts[length]:
                continue
            contribution = weight * responsibilities[length]
            next_mass = counts[length][prefix] + contribution
            if not math.isfinite(next_mass):
                raise ValueError("partitioned routing evidence exceeds binary64")
            counts[length][prefix] = next_mass

    total_mass = discounted_observation_mass(observations)
    retained_mass = math.fsum(
        value for level in counts.values() for value in level.values()
    )
    if retained_mass > total_mass:
        tolerance = 8.0 * math.ulp(max(1.0, total_mass))
        if retained_mass - total_mass > tolerance:
            raise RuntimeError("partitioned evidence exceeds total observation mass")
        retained_mass = total_mass
    omitted_mass = max(0.0, total_mass - retained_mass)
    partitioned = {
        length: [
            (prefix, counts[length][prefix])
            for prefix in selected_prefixes[length]
        ]
        for length in ROUTING_LENGTH_CANDIDATES
    }
    return partitioned, retained_mass, omitted_mass


def _remainder_keys_with_rotating_ties(
    remainders: Mapping[tuple[int, str], float],
    allocation_epoch: int,
    *,
    epsilon: float = APPORTIONMENT_EPSILON,
) -> list[tuple[int, str]]:
    """Rank float remainders and rotate values equal within ``epsilon``."""
    if not math.isfinite(epsilon) or epsilon < 0.0:
        raise ValueError("epsilon must be finite and non-negative")
    if any(
        not math.isfinite(remainder)
        or remainder < -epsilon
        or remainder >= 1.0 + epsilon
        for remainder in remainders.values()
    ):
        raise ValueError("Hamilton remainders must be finite values in [0, 1)")
    ranked = sorted(remainders, key=lambda key: (-remainders[key], key))
    result: list[tuple[int, str]] = []
    start = 0
    while start < len(ranked):
        end = start + 1
        while (
            end < len(ranked)
            and abs(
                remainders[ranked[end]] - remainders[ranked[start]]
            ) <= epsilon
        ):
            end += 1
        group = ranked[start:end]
        if len(group) > 1:
            offset = allocation_epoch % len(group)
            group = group[offset:] + group[:offset]
        result.extend(group)
        start = end
    return result


def apportion_multiresolution_discounted_mass(
    selected_by_len: dict[int, list[tuple[str, float]]],
    discounted_mass: float,
    *,
    allocation_epoch: int = 0,
    specificity_log_bonus: float | None = None,
) -> dict[int, list[tuple[str, float]]]:
    """Preserve fractional discounted evidence until the final route allocation.

    The routing kernel accepts finite non-negative float masses, so this stage
    no longer maps every small positive corpus to the same integer pseudo-count.
    Optional specificity weighting is renormalized to conserve total mass.
    """
    if type(allocation_epoch) is not int or allocation_epoch < 0:
        raise ValueError("allocation_epoch must be a non-negative integer")
    try:
        mass = float(discounted_mass)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("discounted_mass must be representable as a float") from exc
    if not math.isfinite(mass) or mass < 0:
        raise ValueError("discounted_mass must be finite and non-negative")
    if mass > _MAX_EXACT_FLOAT_INTEGER:
        raise ValueError(
            "discounted_mass exceeds the exact binary64 integer envelope"
        )
    if specificity_log_bonus is None:
        raw_bonus = (
            LENGTH_SPECIFICITY_LOG_BONUS
            if ENABLE_LEGACY_EVIDENCE_SPECIFICITY
            else 0.0
        )
    else:
        raw_bonus = specificity_log_bonus
    try:
        specificity_bonus = float(raw_bonus)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("specificity_log_bonus must be representable as a float") from exc
    if not math.isfinite(specificity_bonus):
        raise ValueError("specificity_log_bonus must be finite")

    log_weights: dict[tuple[int, str], float] = {}
    seen_keys: set[tuple[int, str]] = set()
    validated_masses: list[float] = []
    minimum_length = min(ROUTING_LENGTH_CANDIDATES)
    for length in ROUTING_LENGTH_CANDIDATES:
        pairs = selected_by_len.get(length)
        if not pairs:
            raise ValueError(f"selected inventory is missing L{length}")
        for prefix, raw_weight in pairs:
            key = (length, prefix)
            try:
                weight = float(raw_weight)
            except (TypeError, ValueError, OverflowError) as exc:
                raise ValueError(
                    f"routing weight for {key!r} is not representable as a float"
                ) from exc
            if (
                len(prefix) != length
                or not _is_ascii_digits(prefix)
                or key in seen_keys
            ):
                raise ValueError(f"invalid or duplicate routing key {key!r}")
            if not math.isfinite(weight) or weight < 0:
                raise ValueError(f"invalid discounted mass for routing key {key!r}")
            seen_keys.add(key)
            validated_masses.append(weight)
            if weight == 0.0:
                continue
            log_weight = math.log(weight) + (
                specificity_bonus * (length - minimum_length)
            )
            if not math.isfinite(log_weight):
                raise ValueError(
                    f"specificity-adjusted weight for {key!r} is not finite"
                )
            log_weights[key] = log_weight

    try:
        supplied_evidence_mass = math.fsum(validated_masses)
    except OverflowError as exc:
        raise ValueError("routing evidence mass exceeds binary64") from exc
    absolute_tolerance = 8.0 * math.ulp(max(1.0, mass))
    if not math.isclose(
        supplied_evidence_mass,
        mass,
        rel_tol=1e-12,
        abs_tol=absolute_tolerance,
    ):
        raise ValueError(
            "discounted_mass must equal the retained routing-evidence mass"
        )

    counts = {key: 0.0 for key in seen_keys}
    if mass > 0.0:
        if not log_weights:
            raise RuntimeError(
                "positive discounted mass has no multi-resolution routing support"
            )
        maximum_log_weight = max(log_weights.values())
        relative_weights: dict[tuple[int, str], float] = {}
        for key, log_weight in log_weights.items():
            relative = math.exp(log_weight - maximum_log_weight)
            if relative == 0.0 or not math.isfinite(relative):
                raise ValueError(
                    "specificity-adjusted weight dynamic range exceeds binary64"
                )
            relative_weights[key] = relative

        total_relative_weight = math.fsum(relative_weights.values())
        if (
            not math.isfinite(total_relative_weight)
            or total_relative_weight <= 0.0
        ):
            raise RuntimeError("float Hamilton weight normalization failed")

        for key, relative_weight in relative_weights.items():
            adjusted_mass = mass * relative_weight / total_relative_weight
            if not math.isfinite(adjusted_mass) or adjusted_mass < 0.0:
                raise RuntimeError("fractional evidence apportionment is invalid")
            counts[key] = adjusted_mass
        apportioned_mass = math.fsum(counts.values())
        if not math.isclose(
            apportioned_mass,
            mass,
            rel_tol=1e-12,
            abs_tol=absolute_tolerance,
        ):
            raise RuntimeError("fractional evidence apportionment lost mass")

    return {
        length: [
            (prefix, counts[(length, prefix)])
            for prefix, _weight in selected_by_len[length]
        ]
        for length in ROUTING_LENGTH_CANDIDATES
    }


def integerize_multilength_effective_counts(
    selected_by_len: dict[int, list[tuple[str, float]]],
    effective_observation_count: float,
    *,
    allocation_epoch: int = 0,
) -> dict[int, list[tuple[str, float]]]:
    """Compatibility alias returning fractional evidence masses."""
    return apportion_multiresolution_discounted_mass(
        selected_by_len,
        effective_observation_count,
        allocation_epoch=allocation_epoch,
    )


def build_success_max_inventory(
    observations: Sequence[tuple[str, str, float]],
    *,
    allocation_epoch: int = 0,
    prior_strength: float | None = None,
) -> tuple[int, dict[int, list[str]], dict[int, list[tuple[str, float]]], dict[str, float]]:
    """Build one positive-support inventory on the discounted-mass scale."""
    discounted_mass = discounted_observation_mass(observations)
    if prior_strength is None:
        prior_strength = adaptive_prior_strength(discounted_mass)
    selected_by_len = multiresolution_positive_inventory(
        observations,
        allocation_epoch=allocation_epoch,
        prior_strength=prior_strength,
    )
    partitioned_evidence, retained_mass, _omitted_mass = (
        partition_multiresolution_evidence(observations, selected_by_len)
    )
    grouped_counts = apportion_multiresolution_discounted_mass(
        partitioned_evidence,
        retained_mass,
        allocation_epoch=allocation_epoch,
    )
    eligible_by_len = {
        length: [prefix for prefix, _count in grouped_counts[length]]
        for length in ROUTING_LENGTH_CANDIDATES
    }
    weight_map = {
        prefix: float(weight)
        for pairs in selected_by_len.values()
        for prefix, weight in pairs
    }
    evidence_by_length = {
        length: sum(count for _prefix, count in grouped_counts[length])
        for length in ROUTING_LENGTH_CANDIDATES
    }
    primary_length = max(
        ROUTING_LENGTH_CANDIDATES,
        key=lambda length: (evidence_by_length[length], length),
    )
    return primary_length, eligible_by_len, grouped_counts, weight_map


def adaptive_prior_strength(
    discounted_mass: float | None = None,
    *,
    effective_observation_count: float | None = None,
) -> float:
    """Map discounted mass through the configured heuristic prior schedule.

    ``effective_observation_count`` remains as a keyword-only compatibility
    spelling. It denotes discounted mass, not statistical ESS.
    """
    if discounted_mass is not None and effective_observation_count is not None:
        raise ValueError("provide only one discounted-mass argument")
    raw_mass = (
        effective_observation_count
        if discounted_mass is None
        else discounted_mass
    )
    if raw_mass is None:
        raise ValueError("discounted mass is required")
    try:
        mass = float(raw_mass)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("discounted mass must be representable as a float") from exc
    if not math.isfinite(mass) or mass < 0:
        raise ValueError("discounted mass must be finite and non-negative")
    if (
        not math.isfinite(PRIOR_STRENGTH_MIN)
        or not math.isfinite(PRIOR_STRENGTH_MAX)
        or not math.isfinite(PRIOR_STRENGTH_SCALE)
        or PRIOR_STRENGTH_MIN <= 0
        or PRIOR_STRENGTH_MAX < PRIOR_STRENGTH_MIN
        or PRIOR_STRENGTH_SCALE <= 0
    ):
        raise ValueError("invalid adaptive-prior configuration")
    span = PRIOR_STRENGTH_MAX - PRIOR_STRENGTH_MIN
    value = PRIOR_STRENGTH_MIN + span / (
        1.0 + mass / PRIOR_STRENGTH_SCALE
    )
    return max(PRIOR_STRENGTH_MIN, min(PRIOR_STRENGTH_MAX, value))


def adaptive_item_cap(budget: int) -> int:
    if type(budget) is not int or budget < 0:
        raise ValueError("budget must be a non-negative integer")
    if budget == 0:
        return 1
    cap = max(MIN_ITEM_CAP, int(math.ceil(budget * MAX_ITEM_CAP_FRACTION)))
    return min(budget, cap)


def relax_item_cap_for_feasibility(
    budget: int,
    prefix_count: int,
    max_item_cap: int,
) -> int:
    """Feasibility gate: relax the cap just enough to fit the exact budget."""
    if (
        type(budget) is not int
        or type(prefix_count) is not int
        or type(max_item_cap) is not int
    ):
        raise ValueError("budget, prefix_count, and max_item_cap must be integers")
    if budget < 0 or prefix_count <= 0 or max_item_cap <= 0:
        raise ValueError("invalid budget, prefix count, or item cap")
    if prefix_count * max_item_cap >= budget:
        return max_item_cap

    required_cap = int(math.ceil(budget / prefix_count))
    relaxed_cap = max(max_item_cap, required_cap)
    if prefix_count * relaxed_cap < budget:
        raise RuntimeError("dynamic cap relaxation failed the feasibility gate")
    return relaxed_cap


@contextmanager
def _exclusive_file_lock(
    lock_path: Path,
    timeout_seconds: float,
) -> Iterator[None]:
    try:
        timeout = float(timeout_seconds)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("lock timeout must be representable as a float") from exc
    if not math.isfinite(timeout) or timeout <= 0.0:
        raise ValueError("lock timeout must be finite and positive")

    lock_path.parent.mkdir(parents=True, exist_ok=True)
    handle = lock_path.open("a+b")
    acquired = False
    try:
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
            os.fsync(handle.fileno())
        deadline = time.monotonic() + timeout
        while True:
            try:
                handle.seek(0)
                if os.name == "nt":
                    import msvcrt

                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except OSError as exc:
                remaining = deadline - time.monotonic()
                if remaining <= 0.0:
                    raise TimeoutError(
                        f"timed out acquiring epoch lock {lock_path}"
                    ) from exc
                time.sleep(min(0.01, remaining))
        yield
    finally:
        if acquired:
            handle.seek(0)
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()


def next_batch_epoch(
    state_path: str | Path = EPOCH_STATE_PATH,
    *,
    lock_timeout_seconds: float = EPOCH_LOCK_TIMEOUT_SECONDS,
) -> int:
    """Atomically increment epoch state under a cross-process file lock."""
    path = Path(state_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(f"{path.name}.lock")
    with _exclusive_file_lock(lock_path, lock_timeout_seconds):
        if path.exists():
            text = path.read_text(encoding="utf-8").strip()
            if not text.isdigit():
                raise ValueError(f"epoch state is corrupt: {path}")
            previous = int(text)
            if previous >= _MAX_EXACT_FLOAT_INTEGER:
                raise OverflowError("epoch state exceeds the supported integer envelope")
            epoch = previous + 1
        else:
            epoch = 1

        tmp = path.with_name(
            f"{path.name}.{os.getpid()}.{time.time_ns()}.tmp"
        )
        try:
            with tmp.open("w", encoding="utf-8", newline="\n") as handle:
                handle.write(f"{epoch}\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, path)
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass
        return epoch


# =====================================================================
# 4. DATE + DIGIT MODELS (empirical among logged positive events)
# =====================================================================
def build_date_weight_map(
    date_weights: Counter,
    fallback: Sequence[str] = FALLBACK_DATE_POOL,
) -> dict[str, float]:
    if (
        not math.isfinite(DATE_PRIOR_PSEUDOCOUNT)
        or DATE_PRIOR_PSEUDOCOUNT <= 0
    ):
        raise ValueError("DATE_PRIOR_PSEUDOCOUNT must be finite and positive")
    candidates = {
        batch_date
        for batch_date in fallback
        if is_valid_batch_date(batch_date)
    }
    clean_observed: dict[str, float] = {}
    for batch_date, raw_weight in date_weights.items():
        if not is_valid_batch_date(batch_date):
            continue
        try:
            weight = float(raw_weight)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(
                f"date weight for {batch_date!r} is not representable as a float"
            ) from exc
        if not math.isfinite(weight) or weight < 0:
            raise ValueError(f"invalid date weight for {batch_date!r}")
        clean_observed[batch_date] = weight
        candidates.add(batch_date)

    if not candidates:
        raise RuntimeError("no valid dates are available for generation")
    result: dict[str, float] = {}
    for batch_date in sorted(candidates):
        weight = clean_observed.get(batch_date, 0.0) + DATE_PRIOR_PSEUDOCOUNT
        if not math.isfinite(weight):
            raise ValueError(f"smoothed date weight for {batch_date!r} exceeds binary64")
        result[batch_date] = weight
    return result


def _weighted_index(weights: Sequence[float], rng: random.Random) -> int:
    """Sample one index from non-negative weights in one cumulative pass."""
    if not weights:
        raise ValueError("weights must not be empty")
    try:
        numeric_weights = [float(weight) for weight in weights]
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("choice weights must be representable as floats") from exc
    if any(not math.isfinite(weight) or weight < 0 for weight in numeric_weights):
        raise ValueError("choice weights must be finite and non-negative")
    scale = max(numeric_weights)
    if scale == 0.0:
        return rng.randrange(len(numeric_weights))
    scaled_weights = [weight / scale for weight in numeric_weights]
    if any(
        original > 0.0 and scaled == 0.0
        for original, scaled in zip(numeric_weights, scaled_weights)
    ):
        raise ValueError("choice-weight dynamic range exceeds binary64")
    total = math.fsum(scaled_weights)
    if not math.isfinite(total) or total <= 0.0:
        raise ValueError("scaled choice-weight total must be finite and positive")
    unit = float(rng.random())
    if not math.isfinite(unit) or not 0.0 <= unit < 1.0:
        raise ValueError("rng.random() must return a finite value in [0, 1)")
    pick = unit * total
    last_positive_index = max(
        index for index, weight in enumerate(scaled_weights) if weight > 0.0
    )
    cumulative = 0.0
    for index, weight in enumerate(scaled_weights):
        if weight == 0.0:
            continue
        cumulative = math.fsum((cumulative, weight))
        if pick < cumulative:
            return index
    return last_positive_index


def weighted_choice(weight_map: Mapping[str, float], rng: random.Random) -> str:
    """Sample from non-negative weights using a scaled, stable prefix CDF."""
    if not weight_map:
        raise ValueError("weight_map must not be empty")
    keys = list(weight_map.keys())
    return keys[_weighted_index([weight_map[key] for key in keys], rng)]


@dataclass(frozen=True, slots=True)
class WeightedSampler:
    """Validated reusable cumulative distribution for repeated sampling."""

    keys: tuple[object, ...]
    cumulative: tuple[float, ...]
    total: float

    @classmethod
    def from_pairs(cls, pairs: Sequence[tuple[object, float]]) -> "WeightedSampler":
        if not pairs:
            raise ValueError("weighted sampler requires at least one pair")
        try:
            numeric = [(key, float(weight)) for key, weight in pairs]
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError("choice weights must be representable as floats") from exc
        if any(not math.isfinite(weight) or weight < 0.0 for _key, weight in numeric):
            raise ValueError("choice weights must be finite and non-negative")
        scale = max(weight for _key, weight in numeric)
        if scale == 0.0:
            return cls(tuple(key for key, _weight in numeric), (), 0.0)
        positive_keys: list[object] = []
        cumulative: list[float] = []
        running = 0.0
        for key, weight in numeric:
            scaled = weight / scale
            if weight > 0.0 and scaled == 0.0:
                raise ValueError("choice-weight dynamic range exceeds binary64")
            if scaled == 0.0:
                continue
            running = math.fsum((running, scaled))
            positive_keys.append(key)
            cumulative.append(running)
        if not math.isfinite(running) or running <= 0.0:
            raise ValueError("scaled choice-weight total must be finite and positive")
        return cls(tuple(positive_keys), tuple(cumulative), running)

    def choice(self, rng: random.Random) -> object:
        if self.total == 0.0:
            return self.keys[rng.randrange(len(self.keys))]
        unit = float(rng.random())
        if not math.isfinite(unit) or not 0.0 <= unit < 1.0:
            raise ValueError("rng.random() must return a finite value in [0, 1)")
        index = bisect.bisect_right(self.cumulative, unit * self.total)
        if index >= len(self.keys):
            index = len(self.keys) - 1
        return self.keys[index]


def build_digit_models(
    observations: Sequence[tuple[str, str, float]],
    prefixes: Sequence[str],
) -> dict[str, list[list[float]]]:
    """
    For each routing prefix, empirical distribution of the next free digits
    (before Luhn), weighted by recency. Depth limited for robustness.
    """
    if type(DIGIT_MODEL_MAX_DEPTH) is not int or DIGIT_MODEL_MAX_DEPTH < 0:
        raise ValueError("DIGIT_MODEL_MAX_DEPTH must be a non-negative integer")
    if (
        not math.isfinite(DIGIT_MODEL_MIN_SAMPLES)
        or DIGIT_MODEL_MIN_SAMPLES < 0
    ):
        raise ValueError("DIGIT_MODEL_MIN_SAMPLES must be finite and non-negative")
    if (
        not math.isfinite(DIGIT_MODEL_LAPLACE_ALPHA)
        or DIGIT_MODEL_LAPLACE_ALPHA <= 0
    ):
        raise ValueError("DIGIT_MODEL_LAPLACE_ALPHA must be finite and positive")
    ordered_prefixes = sorted(set(prefixes))
    if any(not _is_ascii_digits(prefix) for prefix in ordered_prefixes):
        raise ValueError("digit-model prefixes must contain only ASCII digits")
    weights = _validated_observation_weights(observations)
    tallies: dict[str, list[list[float]]] = {
        prefix: [[0.0] * 10 for _ in range(DIGIT_MODEL_MAX_DEPTH)]
        for prefix in ordered_prefixes
    }
    sample_weight: dict[str, float] = {
        prefix: 0.0 for prefix in ordered_prefixes
    }

    for (card, _date, _raw_weight), weight in zip(observations, weights):
        for prefix in ordered_prefixes:
            if not card.startswith(prefix):
                continue
            if len(card) < TOTAL_CARD_LENGTH:
                continue
            # Free body excludes final Luhn digit.
            body = card[len(prefix) : TOTAL_CARD_LENGTH - 1]
            depth = min(len(body), DIGIT_MODEL_MAX_DEPTH)
            for offset in range(depth):
                digit = body[offset]
                if _is_ascii_digits(digit):
                    value = tallies[prefix][offset][int(digit)] + weight
                    if not math.isfinite(value):
                        raise ValueError("digit tally exceeds binary64")
                    tallies[prefix][offset][int(digit)] = value
            prefix_mass = sample_weight[prefix] + weight
            if not math.isfinite(prefix_mass):
                raise ValueError("digit-model support mass exceeds binary64")
            sample_weight[prefix] = prefix_mass

    models: dict[str, list[list[float]]] = {}
    for prefix, rows in tallies.items():
        if sample_weight[prefix] < DIGIT_MODEL_MIN_SAMPLES:
            continue
        normalized_rows: list[list[float]] = []
        for row in rows:
            row_mass = math.fsum(row)
            denominator = row_mass + 10.0 * DIGIT_MODEL_LAPLACE_ALPHA
            if not math.isfinite(denominator) or denominator <= 0.0:
                raise ValueError("digit-model denominator must be finite and positive")
            normalized_rows.append(
                [
                    (count + DIGIT_MODEL_LAPLACE_ALPHA) / denominator
                    for count in row
                ]
            )
        models[prefix] = normalized_rows
    return models


@dataclass(frozen=True, slots=True)
class DigitMarkovModel:
    """Position-aware conditional rows for one routing prefix."""

    order: int
    rows_by_offset: tuple[dict[str, tuple[float, ...]], ...]


def build_digit_markov_models(
    observations: Sequence[tuple[str, str, float]],
    prefixes: Sequence[str],
    order: int = DIGIT_MODEL_MARKOV_ORDER,
) -> dict[str, DigitMarkovModel]:
    """Build ``P(digit[i] | previous free digits)`` for each prefix.

    FIX #3: a row is retained only when its weighted context support reaches
    ``DIGIT_MODEL_MARKOV_MIN_SUPPORT``. Missing/sparse rows therefore have an
    explicit, deterministic fallback path to the independent position model.
    """
    if type(order) is not int or order < 1:
        raise ValueError("Markov order must be a positive integer")
    if (
        not math.isfinite(DIGIT_MODEL_MARKOV_MIN_SUPPORT)
        or DIGIT_MODEL_MARKOV_MIN_SUPPORT <= 0
    ):
        raise ValueError("Markov minimum support must be finite and positive")
    if type(DIGIT_MODEL_MAX_DEPTH) is not int or DIGIT_MODEL_MAX_DEPTH < 0:
        raise ValueError("DIGIT_MODEL_MAX_DEPTH must be a non-negative integer")
    if (
        not math.isfinite(DIGIT_MODEL_LAPLACE_ALPHA)
        or DIGIT_MODEL_LAPLACE_ALPHA <= 0
    ):
        raise ValueError("DIGIT_MODEL_LAPLACE_ALPHA must be finite and positive")

    ordered_prefixes = sorted(set(prefixes))
    if any(not _is_ascii_digits(prefix) for prefix in ordered_prefixes):
        raise ValueError("digit-model prefixes must contain only ASCII digits")
    weights = _validated_observation_weights(observations)
    tallies: dict[str, list[dict[str, list[float]]]] = {
        prefix: [dict() for _ in range(DIGIT_MODEL_MAX_DEPTH)]
        for prefix in ordered_prefixes
    }
    support: dict[str, list[dict[str, float]]] = {
        prefix: [dict() for _ in range(DIGIT_MODEL_MAX_DEPTH)]
        for prefix in ordered_prefixes
    }

    for (card, _date, _raw_weight), weight in zip(observations, weights):
        if len(card) < TOTAL_CARD_LENGTH or not _is_ascii_digits(card):
            continue
        for prefix in ordered_prefixes:
            if not card.startswith(prefix):
                continue
            body = card[len(prefix) : TOTAL_CARD_LENGTH - 1]
            depth = min(len(body), DIGIT_MODEL_MAX_DEPTH)
            for offset in range(depth):
                context_start = max(0, offset - order)
                context = body[context_start:offset]
                digit = body[offset]
                if not _is_ascii_digits(context + digit):
                    continue
                row = tallies[prefix][offset].setdefault(
                    context, [0.0] * 10
                )
                digit_index = int(digit)
                next_count = row[digit_index] + weight
                next_support = support[prefix][offset].get(context, 0.0) + weight
                if not math.isfinite(next_count) or not math.isfinite(next_support):
                    raise ValueError("Markov digit support exceeds binary64")
                row[digit_index] = next_count
                support[prefix][offset][context] = next_support

    models: dict[str, DigitMarkovModel] = {}
    for prefix in ordered_prefixes:
        normalized_offsets: list[dict[str, tuple[float, ...]]] = []
        retained_rows = 0
        for offset_rows, offset_support in zip(
            tallies[prefix], support[prefix]
        ):
            normalized_contexts: dict[str, tuple[float, ...]] = {}
            for context, row in offset_rows.items():
                context_support = offset_support[context]
                if context_support + APPORTIONMENT_EPSILON < (
                    DIGIT_MODEL_MARKOV_MIN_SUPPORT
                ):
                    continue
                denominator = (
                    context_support + 10.0 * DIGIT_MODEL_LAPLACE_ALPHA
                )
                if not math.isfinite(denominator) or denominator <= 0.0:
                    raise ValueError("Markov denominator must be finite and positive")
                normalized_contexts[context] = tuple(
                    (count + DIGIT_MODEL_LAPLACE_ALPHA) / denominator
                    for count in row
                )
                retained_rows += 1
            normalized_offsets.append(normalized_contexts)
        if retained_rows:
            models[prefix] = DigitMarkovModel(
                order=order,
                rows_by_offset=tuple(normalized_offsets),
            )
    return models


def build_digit_model_bundle(
    observations: Sequence[tuple[str, str, float]],
    prefixes: Sequence[str],
    order: int = DIGIT_MODEL_MARKOV_ORDER,
) -> tuple[dict[str, list[list[float]]], dict[str, DigitMarkovModel]]:
    """Build position and Markov models from one observation/prefix scan."""
    if type(order) is not int or order < 1:
        raise ValueError("Markov order must be a positive integer")
    if type(DIGIT_MODEL_MAX_DEPTH) is not int or DIGIT_MODEL_MAX_DEPTH < 0:
        raise ValueError("DIGIT_MODEL_MAX_DEPTH must be a non-negative integer")
    for name, value, allow_zero in (
        ("DIGIT_MODEL_MIN_SAMPLES", DIGIT_MODEL_MIN_SAMPLES, True),
        ("DIGIT_MODEL_MARKOV_MIN_SUPPORT", DIGIT_MODEL_MARKOV_MIN_SUPPORT, False),
        ("DIGIT_MODEL_LAPLACE_ALPHA", DIGIT_MODEL_LAPLACE_ALPHA, False),
    ):
        if not math.isfinite(value) or value < 0.0 or (not allow_zero and value == 0.0):
            raise ValueError(f"{name} has an invalid value")
    ordered_prefixes = sorted(set(prefixes))
    if any(not _is_ascii_digits(prefix) for prefix in ordered_prefixes):
        raise ValueError("digit-model prefixes must contain only ASCII digits")
    weights = _validated_observation_weights(observations)
    position_tallies = {
        prefix: [[0.0] * 10 for _ in range(DIGIT_MODEL_MAX_DEPTH)]
        for prefix in ordered_prefixes
    }
    prefix_mass = {prefix: 0.0 for prefix in ordered_prefixes}
    markov_tallies = {
        prefix: [dict() for _ in range(DIGIT_MODEL_MAX_DEPTH)]
        for prefix in ordered_prefixes
    }
    markov_support = {
        prefix: [dict() for _ in range(DIGIT_MODEL_MAX_DEPTH)]
        for prefix in ordered_prefixes
    }
    prefixes_by_length: dict[int, set[str]] = defaultdict(set)
    for prefix in ordered_prefixes:
        prefixes_by_length[len(prefix)].add(prefix)

    for (card, _date, _raw_weight), weight in zip(observations, weights):
        if len(card) < TOTAL_CARD_LENGTH or not _is_ascii_digits(card):
            continue
        matching_prefixes = [
            card[:length]
            for length, candidates in prefixes_by_length.items()
            if card[:length] in candidates
        ]
        for prefix in matching_prefixes:
            body = card[len(prefix) : TOTAL_CARD_LENGTH - 1]
            depth = min(len(body), DIGIT_MODEL_MAX_DEPTH)
            next_mass = prefix_mass[prefix] + weight
            if not math.isfinite(next_mass):
                raise ValueError("digit-model support mass exceeds binary64")
            prefix_mass[prefix] = next_mass
            for offset in range(depth):
                digit_index = int(body[offset])
                position_value = (
                    position_tallies[prefix][offset][digit_index] + weight
                )
                context = body[max(0, offset - order) : offset]
                markov_row = markov_tallies[prefix][offset].setdefault(
                    context, [0.0] * 10
                )
                markov_value = markov_row[digit_index] + weight
                context_support = (
                    markov_support[prefix][offset].get(context, 0.0) + weight
                )
                if any(
                    not math.isfinite(value)
                    for value in (position_value, markov_value, context_support)
                ):
                    raise ValueError("digit-model tally exceeds binary64")
                position_tallies[prefix][offset][digit_index] = position_value
                markov_row[digit_index] = markov_value
                markov_support[prefix][offset][context] = context_support

    position_models: dict[str, list[list[float]]] = {}
    for prefix, rows in position_tallies.items():
        if prefix_mass[prefix] < DIGIT_MODEL_MIN_SAMPLES:
            continue
        position_models[prefix] = [
            [
                (count + DIGIT_MODEL_LAPLACE_ALPHA)
                / (math.fsum(row) + 10.0 * DIGIT_MODEL_LAPLACE_ALPHA)
                for count in row
            ]
            for row in rows
        ]

    markov_models: dict[str, DigitMarkovModel] = {}
    for prefix in ordered_prefixes:
        normalized_offsets: list[dict[str, tuple[float, ...]]] = []
        retained_rows = 0
        for offset_rows, offset_support in zip(
            markov_tallies[prefix], markov_support[prefix]
        ):
            normalized_contexts: dict[str, tuple[float, ...]] = {}
            for context, row in offset_rows.items():
                support = offset_support[context]
                if support + APPORTIONMENT_EPSILON < DIGIT_MODEL_MARKOV_MIN_SUPPORT:
                    continue
                denominator = support + 10.0 * DIGIT_MODEL_LAPLACE_ALPHA
                normalized_contexts[context] = tuple(
                    (count + DIGIT_MODEL_LAPLACE_ALPHA) / denominator
                    for count in row
                )
                retained_rows += 1
            normalized_offsets.append(normalized_contexts)
        if retained_rows:
            markov_models[prefix] = DigitMarkovModel(
                order=order,
                rows_by_offset=tuple(normalized_offsets),
            )
    return position_models, markov_models


def _valid_digit_probability_row(probs: Sequence[float] | None) -> bool:
    return bool(
        probs is not None
        and len(probs) == 10
        and all(math.isfinite(prob) and prob >= 0.0 for prob in probs)
        and math.fsum(probs) > 0.0
    )


def sample_free_digits(
    prefix: str,
    needed: int,
    rng: random.Random,
    digit_models: Mapping[str, Sequence[Sequence[float]]] | None,
    *,
    markov_models: Mapping[str, DigitMarkovModel] | None = None,
    sampler_cache: dict[tuple[float, ...], WeightedSampler] | None = None,
) -> str:
    if type(needed) is not int or needed < 0:
        raise ValueError("needed must be a non-negative integer")
    if needed == 0:
        return ""
    position_model = digit_models.get(prefix) if digit_models else None
    markov_model = markov_models.get(prefix) if markov_models else None
    if not position_model and not markov_model:
        return f"{rng.randrange(10 ** needed):0{needed}d}"

    chars: list[str] = []
    for offset in range(needed):
        probs: Sequence[float] | None = None

        # FIX #3: prefer the highest supported conditional row. If a context
        # was pruned for low support, fall back to the independent position row.
        if markov_model and offset < len(markov_model.rows_by_offset):
            context_start = max(0, offset - markov_model.order)
            context = "".join(chars[context_start:offset])
            candidate = markov_model.rows_by_offset[offset].get(context)
            if _valid_digit_probability_row(candidate):
                probs = candidate

        if (
            probs is None
            and position_model
            and offset < len(position_model)
            and offset < DIGIT_MODEL_MAX_DEPTH
        ):
            candidate = position_model[offset]
            if _valid_digit_probability_row(candidate):
                probs = candidate

        if probs is None:
            chars.append(str(rng.randrange(10)))
        else:
            cache_key = tuple(float(prob) for prob in probs)
            sampler = sampler_cache.get(cache_key) if sampler_cache is not None else None
            if sampler is None:
                sampler = WeightedSampler.from_pairs(
                    [(digit, prob) for digit, prob in enumerate(cache_key)]
                )
                if sampler_cache is not None:
                    sampler_cache[cache_key] = sampler
            chars.append(str(sampler.choice(rng)))
    return "".join(chars)


# =====================================================================
# 5. LUHN + PLAN EXECUTION (giữ V8 exact counts)
# =====================================================================
def enforce_parent_child_cap(
    plan: RoutingPlan,
    max_fraction: float = MAX_ITEM_CAP_FRACTION,
    *,
    item_cap: int | None = None,
) -> RoutingPlan:
    """Cap each selected prefix branch, including the prefix's direct quota.

    For every routing key that has selected descendants, the direct allocation
    plus all descendant allocations is capped at ``max_fraction`` of the batch.
    Transfers stay at the donor's prefix length, use exploit mass only (so
    exploration coverage remains intact), and may move multiple safe units at
    once after considering every overlapping branch constraint.
    """
    try:
        fraction = float(max_fraction)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("max_fraction must be representable as a float") from exc
    if not math.isfinite(fraction) or not 0.0 <= fraction <= 1.0:
        raise ValueError("max_fraction must be finite and in [0, 1]")
    if type(plan.budget) is not int or plan.budget < 0:
        raise ValueError("plan budget must be a non-negative integer")

    total = dict(plan.total_by_key)
    explore = dict(plan.explore_by_key)
    exploit = dict(plan.exploit_by_key)
    keys = set(total)
    if set(explore) != keys or set(exploit) != keys:
        raise ValueError("routing plan allocation maps must have identical keys")
    for key in keys:
        length, prefix = key
        values = (total[key], explore[key], exploit[key])
        if (
            type(length) is not int
            or length <= 0
            or len(prefix) != length
            or not _is_ascii_digits(prefix)
            or any(type(value) is not int or value < 0 for value in values)
            or explore[key] + exploit[key] != total[key]
        ):
            raise ValueError(f"invalid routing allocation for {key!r}")
    if sum(total.values()) != plan.budget:
        raise RuntimeError("routing plan total does not match its budget")

    if item_cap is None:
        configured_cap = getattr(plan, "max_item_cap_int", None)
        item_cap = (
            configured_cap
            if type(configured_cap) is int
            else adaptive_item_cap(plan.budget)
        )
    if type(item_cap) is not int or item_cap <= 0:
        raise ValueError("item_cap must be a positive integer")
    key_caps = {
        key: min(item_cap, int(plan.caps_by_key[key]))
        for key in keys
    }
    if any(total[key] > key_caps[key] for key in keys):
        raise RuntimeError("routing plan already violates the per-item cap")

    aggregate_cap = int(
        math.floor(plan.budget * fraction + APPORTIONMENT_EPSILON)
    )
    branches: dict[tuple[int, str], tuple[tuple[int, str], ...]] = {}
    for parent_length, parent_prefix in sorted(keys):
        child_keys = tuple(
            sorted(
                key
                for key in keys
                if key[0] > parent_length and key[1].startswith(parent_prefix)
            )
        )
        if child_keys:
            parent_key = (parent_length, parent_prefix)
            branches[parent_key] = (parent_key, *child_keys)

    def branch_mass(parent_key: tuple[int, str]) -> int:
        return sum(total[key] for key in branches[parent_key])

    max_transfers = max(1, plan.budget * max(1, len(branches)))
    transfers = 0
    while True:
        violations = [
            (branch_mass(parent_key) - aggregate_cap, parent_key)
            for parent_key in branches
            if branch_mass(parent_key) > aggregate_cap
        ]
        if not violations:
            break
        if transfers >= max_transfers:
            raise RuntimeError("parent-child cap redistribution did not converge")

        _excess, parent_key = max(
            violations,
            key=lambda item: (item[0], item[1][0], item[1][1]),
        )
        parent_prefix = parent_key[1]
        donor_keys = [
            key for key in branches[parent_key] if exploit[key] > 0
        ]
        best_transfer: tuple[tuple[object, ...], tuple[int, str], tuple[int, str]] | None = None
        current_masses = {
            constraint: branch_mass(constraint)
            for constraint in branches
        }

        for donor_key in donor_keys:
            donor_length = donor_key[0]
            recipient_keys = [
                key
                for key in keys
                if key[0] == donor_length
                and not key[1].startswith(parent_prefix)
                and total[key] < key_caps[key]
            ]
            for recipient_key in recipient_keys:
                projected_masses: dict[tuple[int, str], int] = {}
                feasible = True
                relief = 0
                for constraint, branch_keys in branches.items():
                    delta = (
                        int(recipient_key in branch_keys)
                        - int(donor_key in branch_keys)
                    )
                    current = current_masses[constraint]
                    projected = current + delta
                    projected_masses[constraint] = projected
                    if current <= aggregate_cap and projected > aggregate_cap:
                        feasible = False
                        break
                    if current > aggregate_cap and projected > current:
                        feasible = False
                        break
                    if current > aggregate_cap and delta < 0:
                        relief += 1
                if not feasible:
                    continue

                recipient_pressures = [
                    projected_masses[constraint]
                    for constraint, branch_keys in branches.items()
                    if recipient_key in branch_keys
                ]
                projected_pressure = max(recipient_pressures, default=0)
                score: tuple[object, ...] = (
                    -relief,
                    projected_pressure,
                    total[recipient_key],
                    -total[donor_key],
                    recipient_key,
                    donor_key,
                )
                candidate = (score, donor_key, recipient_key)
                if best_transfer is None or candidate[0] < best_transfer[0]:
                    best_transfer = candidate

        if best_transfer is None:
            raise RuntimeError(
                "cannot redistribute parent-child excess without violating "
                "the item cap or exploration coverage"
            )

        _score, donor_key, recipient_key = best_transfer
        transfer_count = min(
            exploit[donor_key],
            key_caps[recipient_key] - total[recipient_key],
            current_masses[parent_key] - aggregate_cap,
        )
        for constraint, branch_keys in branches.items():
            delta = (
                int(recipient_key in branch_keys)
                - int(donor_key in branch_keys)
            )
            if delta > 0:
                transfer_count = min(
                    transfer_count,
                    aggregate_cap - current_masses[constraint],
                )
        if transfer_count <= 0:
            raise RuntimeError("parent-child cap redistribution made no progress")
        total[donor_key] -= transfer_count
        exploit[donor_key] -= transfer_count
        total[recipient_key] += transfer_count
        exploit[recipient_key] += transfer_count
        transfers += transfer_count

    if (
        sum(total.values()) != plan.budget
        or sum(explore.values()) != plan.explore_budget
        or sum(exploit.values()) != plan.exploit_budget
        or any(explore[key] + exploit[key] != total[key] for key in keys)
        or any(total[key] > key_caps[key] for key in keys)
        or any(branch_mass(parent) > aggregate_cap for parent in branches)
    ):
        raise RuntimeError("parent-child cap redistribution broke a plan invariant")

    return replace(
        plan,
        total_by_key=total,
        explore_by_key=explore,
        exploit_by_key=exploit,
    )


def generate_full_card(
    prefix: str,
    rng: random.Random,
    *,
    digit_models: dict[str, list[list[float]]] | None = None,
    markov_models: Mapping[str, DigitMarkovModel] | None = None,
    total_len: int = TOTAL_CARD_LENGTH,
    sampler_cache: dict[tuple[float, ...], WeightedSampler] | None = None,
) -> str:
    if not _is_ascii_digits(prefix):
        raise ValueError("prefix must be a non-empty ASCII digit string")
    if type(total_len) is not int or total_len < 2:
        raise ValueError("total_len must be an integer of at least 2")
    needed = (total_len - 1) - len(prefix)
    if needed < 0:
        raise ValueError(f"prefix longer than card body: {prefix!r}")
    if digit_models or markov_models:
        random_part = sample_free_digits(
            prefix,
            needed,
            rng,
            digit_models,
            markov_models=markov_models,
            sampler_cache=sampler_cache,
        )
    else:
        random_part = f"{rng.randrange(10 ** needed):0{needed}d}" if needed > 0 else ""
    partial = prefix + random_part
    return partial + luhn_check_digit(partial)


def audit_batch_prefix_caps(
    records: Sequence[str],
    prefixes: Sequence[str],
    max_fraction: float = MAX_ITEM_CAP_FRACTION,
    *,
    total_card_length: int = TOTAL_CARD_LENGTH,
) -> dict[str, object]:
    """Verify selected-prefix caps against materialized identifiers."""
    try:
        fraction = float(max_fraction)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("max_fraction must be representable as a float") from exc
    if not math.isfinite(fraction) or not 0.0 <= fraction <= 1.0:
        raise ValueError("max_fraction must be finite and in [0, 1]")
    if type(total_card_length) is not int or total_card_length < 2:
        raise ValueError("total_card_length must be an integer of at least 2")
    checked_prefixes = tuple(sorted(set(prefixes), key=lambda value: (len(value), value)))
    if any(
        not _is_ascii_digits(prefix) or len(prefix) >= total_card_length
        for prefix in checked_prefixes
    ):
        raise ValueError("prefix caps require non-empty prefixes shorter than the card")

    identifiers: list[str] = []
    for index, record in enumerate(records):
        if type(record) is not str:
            raise ValueError(f"record[{index}] must be a string")
        identifier = record.split("|", 1)[0]
        if len(identifier) != total_card_length or not _is_ascii_digits(identifier):
            raise ValueError(f"record[{index}] has an invalid identifier")
        identifiers.append(identifier)

    cap = int(math.floor(len(identifiers) * fraction + APPORTIONMENT_EPSILON))
    counts = {
        prefix: sum(identifier.startswith(prefix) for identifier in identifiers)
        for prefix in checked_prefixes
    }
    violations = {prefix: count for prefix, count in counts.items() if count > cap}
    if violations:
        raise RuntimeError(
            f"materialized prefix cap exceeded (cap={cap}): {violations!r}"
        )
    return {"cap": cap, "counts_by_prefix": counts, "violations": violations}


def _deterministic_card_candidate(
    prefix: str,
    free_value: int,
    *,
    total_len: int = TOTAL_CARD_LENGTH,
) -> str:
    needed = (total_len - 1) - len(prefix)
    if needed < 0:
        raise ValueError(f"prefix longer than card body: {prefix!r}")
    if type(free_value) is not int or not 0 <= free_value < 10 ** needed:
        raise ValueError("free_value is outside the prefix candidate space")
    random_part = f"{free_value:0{needed}d}" if needed else ""
    partial = prefix + random_part
    return partial + luhn_check_digit(partial)


def execute_routing_plan(
    plan: RoutingPlan,
    date_weights: dict[str, float],
    rng: random.Random,
    *,
    digit_models: dict[str, list[list[float]]] | None = None,
    markov_models: Mapping[str, DigitMarkovModel] | None = None,
    constrained_prefixes: Sequence[str] = (),
    prefix_cap_fraction: float | None = None,
    routing_keys_out: list[tuple[int, str]] | None = None,
) -> list[str]:
    """
    Execute the V8 integer plan exactly. Dates use positive-event weights.
    Free digits ~ optional empirical model under each prefix.
    """
    records: list[str] = []
    materialized_routes: list[tuple[int, str]] = []
    if routing_keys_out is not None and routing_keys_out:
        raise ValueError("routing_keys_out must be empty")
    generated_serials: set[str] = set()
    date_sampler = WeightedSampler.from_pairs(list(date_weights.items()))
    digit_sampler_cache: dict[tuple[float, ...], WeightedSampler] = {}
    checked_constraints = tuple(
        sorted(set(constrained_prefixes), key=lambda value: (len(value), value))
    )
    if prefix_cap_fraction is None:
        if checked_constraints:
            raise ValueError("prefix_cap_fraction is required with constrained_prefixes")
        branch_cap = plan.budget
    else:
        try:
            fraction = float(prefix_cap_fraction)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(
                "prefix_cap_fraction must be representable as a float"
            ) from exc
        if not math.isfinite(fraction) or not 0.0 <= fraction <= 1.0:
            raise ValueError("prefix_cap_fraction must be finite and in [0, 1]")
        if not checked_constraints or any(
            not _is_ascii_digits(prefix) or len(prefix) >= TOTAL_CARD_LENGTH
            for prefix in checked_constraints
        ):
            raise ValueError("constrained_prefixes contains an invalid prefix")
        branch_cap = int(
            math.floor(plan.budget * fraction + APPORTIONMENT_EPSILON)
        )
    materialized_prefix_counts: Counter = Counter()
    remaining_required_by_prefix: Counter = Counter()

    def candidate_is_available(card_number: str) -> bool:
        if card_number in generated_serials:
            return False
        return all(
            materialized_prefix_counts[prefix]
            + int(card_number.startswith(prefix))
            + remaining_required_by_prefix[prefix]
            <= branch_cap
            for prefix in checked_constraints
        )

    def accept_candidate(card_number: str) -> None:
        generated_serials.add(card_number)
        for prefix in checked_constraints:
            if card_number.startswith(prefix):
                materialized_prefix_counts[prefix] += 1

    route_slots = [
        key
        for key, exact_count in plan.total_by_key.items()
        for _slot in range(exact_count)
    ]
    if len(route_slots) != plan.budget:
        raise RuntimeError("routing schedule does not match plan budget")
    rng.shuffle(route_slots)
    # Materialize the most specific routes first. The reservation check below
    # is still authoritative, but this ordering reduces avoidable rejection.
    route_slots.sort(key=lambda key: key[0], reverse=True)
    for _length, route_prefix in route_slots:
        for constraint in checked_constraints:
            if route_prefix.startswith(constraint):
                remaining_required_by_prefix[constraint] += 1
    impossible_reservations = {
        prefix: count
        for prefix, count in remaining_required_by_prefix.items()
        if count > branch_cap
    }
    if impossible_reservations:
        raise RuntimeError(
            "routing plan cannot satisfy materialized prefix caps: "
            f"{impossible_reservations!r}"
        )
    attempts_by_key: Counter = Counter()
    attempt_limits = {
        key: max(100, min(10_000, exact_count * 50))
        for key, exact_count in plan.total_by_key.items()
    }
    fallback_start_by_key: dict[tuple[int, str], int] = {}
    fallback_cursor_by_key: Counter = Counter()

    for length, prefix in route_slots:
        key = (length, prefix)
        for constraint in checked_constraints:
            if prefix.startswith(constraint):
                remaining_required_by_prefix[constraint] -= 1
        created = False
        while attempts_by_key[key] < attempt_limits[key]:
            attempts_by_key[key] += 1
            card_number = generate_full_card(
                prefix,
                rng,
                digit_models=digit_models,
                markov_models=markov_models,
                sampler_cache=digit_sampler_cache,
            )
            if not candidate_is_available(card_number):
                continue
            accept_candidate(card_number)

            batch_date = str(date_sampler.choice(rng))
            month, year_short = batch_date.split("/")
            # Generate all three CVC digits uniformly.
            cvv = f"{rng.randrange(1000):03d}"
            records.append(f"{card_number}|{month}|20{year_short}|{cvv}")
            materialized_routes.append(key)
            created = True
            break

        if not created:
            needed = (TOTAL_CARD_LENGTH - 1) - len(prefix)
            candidate_space = 10 ** needed
            start = fallback_start_by_key.setdefault(
                key, rng.randrange(candidate_space)
            )
            scan_limit = min(
                candidate_space,
                max(1_000, (len(generated_serials) + 1) * 20),
            )
            for offset in range(scan_limit):
                cursor = fallback_cursor_by_key[key] + offset
                free_value = (start + cursor) % candidate_space
                card_number = _deterministic_card_candidate(prefix, free_value)
                if not candidate_is_available(card_number):
                    continue
                fallback_cursor_by_key[key] = cursor + 1
                accept_candidate(card_number)
                batch_date = str(date_sampler.choice(rng))
                month, year_short = batch_date.split("/")
                cvv = f"{rng.randrange(1000):03d}"
                records.append(f"{card_number}|{month}|20{year_short}|{cvv}")
                materialized_routes.append(key)
                created = True
                break

        if not created:
            raise RuntimeError(
                "Could not materialize a unique, prefix-cap-compliant card "
                f"for prefix {prefix} after randomized and deterministic search"
            )

    paired_records = list(zip(records, materialized_routes))
    rng.shuffle(paired_records)
    records = [record for record, _key in paired_records]
    if routing_keys_out is not None:
        routing_keys_out.extend(key for _record, key in paired_records)
    return records


def audit_batch_results(
    records: Sequence[str],
    expected_budget: int,
    *,
    total_card_length: int = TOTAL_CARD_LENGTH,
) -> dict[str, int]:
    """Validate batch count, format, checksum and uniqueness before saving.

    Model quality and aggregate caps across overlapping prefixes are not
    evaluated by this audit.
    """
    if isinstance(records, (str, bytes, bytearray)):
        raise ValueError("records must be a non-string sequence")
    if type(expected_budget) is not int or expected_budget < 0:
        raise ValueError("expected_budget must be a non-negative integer")
    if type(total_card_length) is not int or total_card_length < 2:
        raise ValueError("total_card_length must be an integer of at least 2")
    if len(records) != expected_budget:
        raise RuntimeError(
            f"exact budget mismatch: expected {expected_budget}, got {len(records)}"
        )

    seen_cards: set[str] = set()
    seen_dates: set[str] = set()
    for index, record in enumerate(records):
        if type(record) is not str:
            raise ValueError(f"record[{index}] must be a string")
        parts = record.split("|")
        if len(parts) != 4:
            raise ValueError(
                f"record[{index}] must have card|MM|YYYY|CVV format"
            )
        card_number, month_text, year_text, extension_code = parts

        if (
            len(card_number) != total_card_length
            or not _is_ascii_digits(card_number)
        ):
            raise ValueError(
                f"record[{index}] has an invalid card/ID length or digit format"
            )
        if not luhn_is_valid(card_number):
            raise ValueError(f"record[{index}] failed the Luhn checksum")
        if card_number in seen_cards:
            raise RuntimeError(f"record[{index}] duplicates card/ID {card_number}")
        seen_cards.add(card_number)

        if (
            len(month_text) != 2
            or len(year_text) != 4
            or not _is_ascii_digits(month_text)
            or not _is_ascii_digits(year_text)
            or not is_valid_batch_date(f"{month_text}/{year_text[-2:]}")
            or int(year_text) != 2000 + int(year_text[-2:])
        ):
            raise ValueError(f"record[{index}] has an invalid expiry date")
        seen_dates.add(f"{month_text}/{year_text}")

        if (
            len(extension_code) != 3
            or not _is_ascii_digits(extension_code)
        ):
            raise ValueError(f"record[{index}] has an invalid extension code")

    return {
        "records": len(records),
        "unique_cards": len(seen_cards),
        "unique_dates": len(seen_dates),
    }


def _smoothed_kl_divergence(
    output_counts: Mapping[object, float],
    corpus_counts: Mapping[object, float],
    *,
    alpha: float,
) -> float:
    """Return D_KL(output || corpus) over the union of observed atoms."""
    keys = set(output_counts) | set(corpus_counts)
    if not keys:
        return 0.0
    if not math.isfinite(alpha) or alpha <= 0.0:
        raise ValueError("KL smoothing alpha must be finite and positive")
    for source_name, counts in (
        ("output", output_counts),
        ("corpus", corpus_counts),
    ):
        if any(
            not math.isfinite(float(value)) or float(value) < 0.0
            for value in counts.values()
        ):
            raise ValueError(f"{source_name} KL counts must be finite and non-negative")
    output_total = math.fsum(float(output_counts.get(key, 0.0)) for key in keys)
    corpus_total = math.fsum(float(corpus_counts.get(key, 0.0)) for key in keys)
    output_denominator = output_total + alpha * len(keys)
    corpus_denominator = corpus_total + alpha * len(keys)
    return math.fsum(
        (
            (float(output_counts.get(key, 0.0)) + alpha) / output_denominator
        )
        * math.log(
            (
                (float(output_counts.get(key, 0.0)) + alpha)
                / output_denominator
            )
            /
            (
                (float(corpus_counts.get(key, 0.0)) + alpha)
                / corpus_denominator
            )
        )
        for key in keys
    )


def build_model_audit_reference(
    observations: Sequence[tuple[str, str, float]],
    *,
    prefix_lengths: Sequence[int] = PREFIX_LENGTHS,
    total_card_length: int = TOTAL_CARD_LENGTH,
    routing_prefixes: Sequence[str] = (),
) -> dict[str, object]:
    """Aggregate a reference corpus once for reuse by multiple audits."""
    if type(total_card_length) is not int or total_card_length < 2:
        raise ValueError("total_card_length must be an integer of at least 2")
    lengths = tuple(sorted(set(prefix_lengths)))
    if not lengths or any(
        type(length) is not int or length <= 0 or length >= total_card_length
        for length in lengths
    ):
        raise ValueError("prefix_lengths must contain valid positive lengths")

    weights = _validated_observation_weights(observations)
    route_keys = tuple(
        sorted(
            {(len(prefix), prefix) for prefix in routing_prefixes},
            key=lambda key: (key[0], key[1]),
        )
    )
    if any(
        not _is_ascii_digits(prefix) or length >= total_card_length
        for length, prefix in route_keys
    ):
        raise ValueError("routing_prefixes contains an invalid prefix")
    prefix_counts = {length: defaultdict(float) for length in lengths}
    digit_counts = [[0.0] * 10 for _ in range(total_card_length - 1)]
    pair_counts = [defaultdict(float) for _ in range(total_card_length - 1)]
    record_count = 0
    total_weight = 0.0
    route_stats: dict[tuple[int, str], dict[str, object]] = {
        key: {
            "record_count": 0,
            "total_weight": 0.0,
            "digit_counts_by_offset": [
                [0.0] * 10 for _ in range(DIGIT_MODEL_MAX_DEPTH)
            ],
            "pair_counts_by_offset": [
                defaultdict(float) for _ in range(DIGIT_MODEL_MAX_DEPTH)
            ],
        }
        for key in route_keys
    }
    for (identifier, _date, _raw_weight), weight in zip(observations, weights):
        if len(identifier) != total_card_length or not _is_ascii_digits(identifier):
            continue
        record_count += 1
        total_weight += weight
        for length in lengths:
            prefix_counts[length][identifier[:length]] += weight
        for position in range(total_card_length - 1):
            digit_counts[position][int(identifier[position])] += weight
        for position in range(1, total_card_length - 1):
            pair_counts[position][identifier[position - 1 : position + 1]] += weight
        for key, stats in route_stats.items():
            route_length, route_prefix = key
            if not identifier.startswith(route_prefix):
                continue
            stats["record_count"] += 1
            stats["total_weight"] += weight
            depth = min(
                DIGIT_MODEL_MAX_DEPTH,
                total_card_length - 1 - route_length,
            )
            digit_rows = stats["digit_counts_by_offset"]
            pair_rows = stats["pair_counts_by_offset"]
            for offset in range(depth):
                absolute_position = route_length + offset
                digit_rows[offset][int(identifier[absolute_position])] += weight
            for offset in range(1, depth):
                absolute_position = route_length + offset
                pair = identifier[absolute_position - 1 : absolute_position + 1]
                pair_rows[offset][pair] += weight

    return {
        "total_card_length": total_card_length,
        "prefix_lengths": lengths,
        "record_count": record_count,
        "total_weight": total_weight,
        "prefix_counts_by_length": {
            length: dict(counts) for length, counts in prefix_counts.items()
        },
        "digit_counts_by_position": tuple(tuple(row) for row in digit_counts),
        "pair_counts_by_position": tuple(dict(row) for row in pair_counts),
        "route_stats": {
            key: {
                "record_count": int(stats["record_count"]),
                "total_weight": float(stats["total_weight"]),
                "digit_counts_by_offset": tuple(
                    tuple(row) for row in stats["digit_counts_by_offset"]
                ),
                "pair_counts_by_offset": tuple(
                    dict(row) for row in stats["pair_counts_by_offset"]
                ),
            }
            for key, stats in route_stats.items()
        },
    }


def audit_model_quality(
    records: Sequence[str],
    observations: Sequence[tuple[str, str, float]],
    *,
    prefix_lengths: Sequence[int] = PREFIX_LENGTHS,
    thresholds: Mapping[str, float] | None = None,
    smoothing_alpha: float = MODEL_AUDIT_SMOOTHING_ALPHA,
    total_card_length: int = TOTAL_CARD_LENGTH,
    reference: Mapping[str, object] | None = None,
    routing_keys: Sequence[tuple[int, str]] | None = None,
    expected_batch_size: int | None = None,
) -> dict[str, object]:
    """Measure batch fidelity against an explicitly supplied reference corpus.

    With routing metadata, digit and adjacent-pair metrics use free-digit
    offsets under each actual route, so fixed routing digits are not attributed
    to the sampler. Without metadata, the compatibility path covers only the
    suffix after the longest routing prefix. A missing reference is reported as
    ``insufficient_data`` rather than either a pass or a quality failure. A
    passing result is explicitly an operational heuristic decision, not a
    calibrated statistical or out-of-sample generalization claim.
    """
    if isinstance(records, (str, bytes, bytearray)) or not records:
        raise ValueError("records must be a non-empty non-string sequence")
    if type(total_card_length) is not int or total_card_length < 2:
        raise ValueError("total_card_length must be an integer of at least 2")
    if expected_batch_size is not None and (
        type(expected_batch_size) is not int or expected_batch_size <= 0
    ):
        raise ValueError("expected_batch_size must be a positive integer or None")
    if not math.isfinite(smoothing_alpha) or smoothing_alpha <= 0.0:
        raise ValueError("smoothing_alpha must be finite and positive")

    lengths = tuple(sorted(set(prefix_lengths)))
    if not lengths or any(
        type(length) is not int or length <= 0 or length >= total_card_length
        for length in lengths
    ):
        raise ValueError("prefix_lengths must contain valid positive lengths")
    if reference is None:
        reference = build_model_audit_reference(
            observations,
            prefix_lengths=lengths,
            total_card_length=total_card_length,
        )
    if (
        reference.get("total_card_length") != total_card_length
        or tuple(reference.get("prefix_lengths", ())) != lengths
    ):
        raise ValueError("audit reference configuration does not match the audit")

    cards: list[str] = []
    for index, record in enumerate(records):
        if type(record) is not str:
            raise ValueError(f"record[{index}] must be a string")
        identifier = record.split("|", 1)[0]
        if len(identifier) != total_card_length or not _is_ascii_digits(identifier):
            raise ValueError(f"record[{index}] has an invalid identifier")
        cards.append(identifier)

    default_thresholds = {
        "max_mean_prefix_kl_divergence": MODEL_AUDIT_MAX_MEAN_PREFIX_KL_DIVERGENCE,
        "max_mean_digit_reduced_chi_square": MODEL_AUDIT_MAX_MEAN_DIGIT_REDUCED_CHI_SQUARE,
        "max_mean_adjacent_pair_kl_divergence": (
            MODEL_AUDIT_MAX_MEAN_ADJACENT_PAIR_KL_DIVERGENCE
        ),
        "max_route_digit_reduced_chi_square": (
            MODEL_AUDIT_MAX_ROUTE_DIGIT_REDUCED_CHI_SQUARE
        ),
        "max_route_adjacent_pair_kl_divergence": (
            MODEL_AUDIT_MAX_ROUTE_ADJACENT_PAIR_KL_DIVERGENCE
        ),
        "min_prefix_coverage_ratio": MODEL_AUDIT_MIN_PREFIX_COVERAGE_RATIO,
        "min_route_reference_coverage_ratio": (
            MODEL_AUDIT_MIN_ROUTE_REFERENCE_COVERAGE_RATIO
        ),
        "min_reference_prefix_recall_ratio": (
            MODEL_AUDIT_MIN_REFERENCE_PREFIX_RECALL_RATIO
        ),
    }
    if thresholds is not None:
        unknown = set(thresholds) - set(default_thresholds)
        if unknown:
            raise ValueError(f"unknown model-audit thresholds: {sorted(unknown)!r}")
        default_thresholds.update(
            {name: float(value) for name, value in thresholds.items()}
        )
    if any(
        not math.isfinite(value) or value < 0.0
        for value in default_thresholds.values()
    ):
        raise ValueError("model-audit thresholds must be finite and non-negative")
    for name in (
        "min_prefix_coverage_ratio",
        "min_route_reference_coverage_ratio",
        "min_reference_prefix_recall_ratio",
    ):
        if default_thresholds[name] > 1.0:
            raise ValueError(f"{name} cannot exceed one")

    reference_count = int(reference["record_count"])
    reference_mass = float(reference["total_weight"])
    profile_batch_size = (
        len(cards)
        if expected_batch_size is None
        else expected_batch_size
    )
    threshold_profile_applicable = (
        thresholds is not None
        or len(cards) == profile_batch_size
        and reference_count >= MODEL_AUDIT_THRESHOLD_PROFILE_MIN_REFERENCE_EVENTS
    )
    if reference_count == 0 or reference_mass <= 0.0:
        return {
            "status": "insufficient_data",
            "decision": "not_evaluable",
            "decision_scope": "operational_heuristic",
            "statistically_calibrated": False,
            "generalization_validated": False,
            "passed": None,
            "reason": "reference corpus has no positive weighted observations",
            "checks": {
                "prefix_kl_divergence": None,
                "digit_chi_square": None,
                "adjacent_pair_kl_divergence": None,
                "route_digit_chi_square": None,
                "route_adjacent_pair_kl_divergence": None,
                "generated_prefix_support": None,
                "reference_prefix_recall": None,
                "route_reference_coverage": None,
            },
            "thresholds": default_thresholds,
            "threshold_profile": MODEL_AUDIT_THRESHOLD_PROFILE,
            "threshold_profile_batch_size": profile_batch_size,
            "threshold_profile_applicable": threshold_profile_applicable,
            "metrics": {
                "reference_record_count": reference_count,
                "reference_mass": reference_mass,
                "prefix_kl_divergence_by_length": {},
                "mean_prefix_kl_divergence": None,
                "digit_chi_square_by_position": {},
                "digit_reduced_chi_square_by_position": {},
                "mean_digit_reduced_chi_square": None,
                "prefix_coverage_by_length": {},
                "prefix_coverage_ratio": None,
                "generated_prefix_support_ratio": None,
                "reference_prefix_recall_ratio": None,
                "weighted_generated_prefix_support_ratio": None,
                "route_reference_coverage_ratio": None,
                "route_quality_by_key": {},
                "adjacent_pair_kl_divergence_by_position": {},
                "mean_adjacent_pair_kl_divergence": None,
            },
        }

    reference_prefix_counts = reference["prefix_counts_by_length"]
    reference_digit_counts = reference["digit_counts_by_position"]
    reference_pair_counts = reference["pair_counts_by_position"]
    output_prefix_counts = {length: Counter() for length in lengths}
    route_rows: list[tuple[int, str]] | None = None
    if routing_keys is not None:
        route_rows = list(routing_keys)
        if len(route_rows) != len(cards):
            raise ValueError("routing_keys must align one-for-one with records")
        for index, (identifier, route_key) in enumerate(zip(cards, route_rows)):
            if (
                not isinstance(route_key, tuple)
                or len(route_key) != 2
                or type(route_key[0]) is not int
                or type(route_key[1]) is not str
                or route_key[0] != len(route_key[1])
                or not identifier.startswith(route_key[1])
            ):
                raise ValueError(f"routing_keys[{index}] does not match its record")
        required_route_keys = set(route_rows)
        cached_route_keys = set(reference.get("route_stats", {}))
        if not required_route_keys.issubset(cached_route_keys):
            reference = build_model_audit_reference(
                observations,
                prefix_lengths=lengths,
                total_card_length=total_card_length,
                routing_prefixes=[prefix for _length, prefix in required_route_keys],
            )
            reference_prefix_counts = reference["prefix_counts_by_length"]
            reference_digit_counts = reference["digit_counts_by_position"]
            reference_pair_counts = reference["pair_counts_by_position"]

    if route_rows is None:
        longest_prefix = max(lengths)
        digit_positions = tuple(range(longest_prefix, total_card_length - 1))
        pair_positions = tuple(range(longest_prefix + 1, total_card_length - 1))
        position_basis = "absolute_suffix_position"
    else:
        maximum_depth = max(
            (
                min(DIGIT_MODEL_MAX_DEPTH, total_card_length - 1 - length)
                for length, _prefix in route_rows
            ),
            default=0,
        )
        digit_positions = tuple(range(maximum_depth))
        pair_positions = tuple(range(1, maximum_depth))
        position_basis = "free_digit_offset"
    output_digit_counts = {position: Counter() for position in digit_positions}
    output_pair_counts = {position: Counter() for position in pair_positions}
    output_route_digit_counts: dict[tuple[int, str], list[Counter]] = {}
    output_route_pair_counts: dict[tuple[int, str], list[Counter]] = {}
    for record_index, identifier in enumerate(cards):
        for length in lengths:
            output_prefix_counts[length][identifier[:length]] += 1
        if route_rows is None:
            for position in digit_positions:
                output_digit_counts[position][int(identifier[position])] += 1
            for position in pair_positions:
                output_pair_counts[position][identifier[position - 1 : position + 1]] += 1
        else:
            route_key = route_rows[record_index]
            route_length = route_key[0]
            depth = min(
                DIGIT_MODEL_MAX_DEPTH,
                total_card_length - 1 - route_length,
            )
            route_digit_rows = output_route_digit_counts.setdefault(
                route_key, [Counter() for _ in range(DIGIT_MODEL_MAX_DEPTH)]
            )
            route_pair_rows = output_route_pair_counts.setdefault(
                route_key, [Counter() for _ in range(DIGIT_MODEL_MAX_DEPTH)]
            )
            for offset in range(depth):
                absolute_position = route_length + offset
                digit = int(identifier[absolute_position])
                output_digit_counts[offset][digit] += 1
                route_digit_rows[offset][digit] += 1
            for offset in range(1, depth):
                absolute_position = route_length + offset
                pair = identifier[absolute_position - 1 : absolute_position + 1]
                output_pair_counts[offset][pair] += 1
                route_pair_rows[offset][pair] += 1

    prefix_kl_by_length: dict[int, float] = {}
    prefix_coverage_by_length: dict[int, float] = {}
    supported_prefixes = 0
    output_prefixes = 0
    supported_output_records = 0
    total_output_prefix_records = 0
    recalled_reference_prefixes = 0
    total_reference_prefixes = 0
    for length in lengths:
        output_counts = output_prefix_counts[length]
        corpus_counts = reference_prefix_counts[length]
        prefix_kl_by_length[length] = _smoothed_kl_divergence(
            output_counts, corpus_counts, alpha=smoothing_alpha
        )
        supported = sum(
            corpus_counts.get(prefix, 0.0) > 0.0 for prefix in output_counts
        )
        count = len(output_counts)
        prefix_coverage_by_length[length] = supported / count if count else 1.0
        supported_prefixes += supported
        output_prefixes += count
        supported_output_records += sum(
            output_count
            for prefix, output_count in output_counts.items()
            if corpus_counts.get(prefix, 0.0) > 0.0
        )
        total_output_prefix_records += sum(output_counts.values())
        supported_reference = {
            prefix for prefix, weight in corpus_counts.items() if weight > 0.0
        }
        recalled_reference_prefixes += len(set(output_counts) & supported_reference)
        total_reference_prefixes += len(supported_reference)
    mean_prefix_kl = math.fsum(prefix_kl_by_length.values()) / len(lengths)
    coverage_ratio = supported_prefixes / output_prefixes if output_prefixes else 1.0
    weighted_generated_support_ratio = (
        supported_output_records / total_output_prefix_records
        if total_output_prefix_records
        else 1.0
    )
    reference_prefix_recall_ratio = (
        recalled_reference_prefixes / total_reference_prefixes
        if total_reference_prefixes
        else 0.0
    )

    chi_square_by_position: dict[int, float] = {}
    reduced_chi_square_by_position: dict[int, float] = {}
    adjacent_pair_kl_by_position: dict[int, float] = {}
    route_quality_by_key: dict[tuple[int, str], dict[str, object]] = {}
    route_reference_coverage_ratio = 1.0
    worst_route_digit_chi_square: float | None = None
    worst_route_pair_kl: float | None = None
    if route_rows is None:
        for position in digit_positions:
            corpus_counts = reference_digit_counts[position]
            corpus_mass = math.fsum(corpus_counts)
            denominator = corpus_mass + 10.0 * smoothing_alpha
            output_count = sum(output_digit_counts[position].values())
            expected = [
                output_count * (count + smoothing_alpha) / denominator
                for count in corpus_counts
            ]
            statistic = math.fsum(
                (output_digit_counts[position].get(digit, 0) - expected[digit]) ** 2
                / expected[digit]
                for digit in range(10)
            )
            chi_square_by_position[position] = statistic
            reduced_chi_square_by_position[position] = statistic / 9.0
        for position in pair_positions:
            adjacent_pair_kl_by_position[position] = _smoothed_kl_divergence(
                output_pair_counts[position],
                reference_pair_counts[position],
                alpha=smoothing_alpha,
            )
    else:
        route_counts = Counter(route_rows)
        cached_route_stats = reference.get("route_stats", {})
        digit_stats_by_offset: dict[int, list[tuple[int, float]]] = defaultdict(list)
        pair_stats_by_offset: dict[int, list[tuple[int, float]]] = defaultdict(list)
        supported_output_count = 0
        for route_key, route_count in route_counts.items():
            stats = cached_route_stats.get(route_key)
            if not stats or float(stats["total_weight"]) <= 0.0:
                route_quality_by_key[route_key] = {
                    "status": "insufficient_data",
                    "output_count": route_count,
                    "reference_count": 0,
                    "reference_mass": 0.0,
                    "mean_digit_reduced_chi_square": None,
                    "mean_adjacent_pair_kl_divergence": None,
                }
                continue
            supported_output_count += route_count
            route_length = route_key[0]
            depth = min(
                DIGIT_MODEL_MAX_DEPTH,
                total_card_length - 1 - route_length,
            )
            route_digit_values: list[float] = []
            route_pair_values: list[float] = []
            for offset in range(depth):
                corpus_counts = stats["digit_counts_by_offset"][offset]
                corpus_mass = math.fsum(corpus_counts)
                denominator = corpus_mass + 10.0 * smoothing_alpha
                output_counts = output_route_digit_counts[route_key][offset]
                output_count = sum(output_counts.values())
                expected = [
                    output_count * (count + smoothing_alpha) / denominator
                    for count in corpus_counts
                ]
                statistic = math.fsum(
                    (output_counts.get(digit, 0) - expected[digit]) ** 2
                    / expected[digit]
                    for digit in range(10)
                )
                reduced = statistic / 9.0
                route_digit_values.append(reduced)
                digit_stats_by_offset[offset].append((route_count, reduced))
            for offset in range(1, depth):
                pair_kl = _smoothed_kl_divergence(
                    output_route_pair_counts[route_key][offset],
                    stats["pair_counts_by_offset"][offset],
                    alpha=smoothing_alpha,
                )
                route_pair_values.append(pair_kl)
                pair_stats_by_offset[offset].append((route_count, pair_kl))
            route_digit_mean = (
                math.fsum(route_digit_values) / len(route_digit_values)
                if route_digit_values
                else None
            )
            route_pair_mean = (
                math.fsum(route_pair_values) / len(route_pair_values)
                if route_pair_values
                else None
            )
            route_quality_by_key[route_key] = {
                "status": "evaluated",
                "output_count": route_count,
                "reference_count": int(stats["record_count"]),
                "reference_mass": float(stats["total_weight"]),
                "mean_digit_reduced_chi_square": route_digit_mean,
                "mean_adjacent_pair_kl_divergence": route_pair_mean,
            }
        route_reference_coverage_ratio = supported_output_count / len(cards)
        for offset, values in digit_stats_by_offset.items():
            weight_total = sum(weight for weight, _value in values)
            reduced_chi_square_by_position[offset] = math.fsum(
                weight * value for weight, value in values
            ) / weight_total
            chi_square_by_position[offset] = reduced_chi_square_by_position[offset] * 9.0
        for offset, values in pair_stats_by_offset.items():
            weight_total = sum(weight for weight, _value in values)
            adjacent_pair_kl_by_position[offset] = math.fsum(
                weight * value for weight, value in values
            ) / weight_total
        evaluated_routes = [
            metrics
            for metrics in route_quality_by_key.values()
            if metrics["status"] == "evaluated"
        ]
        digit_route_values = [
            float(metrics["mean_digit_reduced_chi_square"])
            for metrics in evaluated_routes
            if metrics["mean_digit_reduced_chi_square"] is not None
        ]
        pair_route_values = [
            float(metrics["mean_adjacent_pair_kl_divergence"])
            for metrics in evaluated_routes
            if metrics["mean_adjacent_pair_kl_divergence"] is not None
        ]
        worst_route_digit_chi_square = max(digit_route_values, default=None)
        worst_route_pair_kl = max(pair_route_values, default=None)

    mean_reduced_chi_square = (
        math.fsum(reduced_chi_square_by_position.values())
        / len(reduced_chi_square_by_position)
        if reduced_chi_square_by_position
        else None
    )
    mean_adjacent_pair_kl = (
        math.fsum(adjacent_pair_kl_by_position.values())
        / len(adjacent_pair_kl_by_position)
        if adjacent_pair_kl_by_position
        else None
    )

    checks: dict[str, bool | None] = {
        "prefix_kl_divergence": mean_prefix_kl
        <= default_thresholds["max_mean_prefix_kl_divergence"]
        + APPORTIONMENT_EPSILON,
        "digit_chi_square": (
            None
            if mean_reduced_chi_square is None
            else mean_reduced_chi_square
            <= default_thresholds["max_mean_digit_reduced_chi_square"]
            + APPORTIONMENT_EPSILON
        ),
        "adjacent_pair_kl_divergence": (
            None
            if mean_adjacent_pair_kl is None
            else mean_adjacent_pair_kl
            <= default_thresholds["max_mean_adjacent_pair_kl_divergence"]
            + APPORTIONMENT_EPSILON
        ),
        "route_digit_chi_square": (
            None
            if route_rows is None or worst_route_digit_chi_square is None
            else worst_route_digit_chi_square
            <= default_thresholds["max_route_digit_reduced_chi_square"]
            + APPORTIONMENT_EPSILON
        ),
        "route_adjacent_pair_kl_divergence": (
            None
            if route_rows is None or worst_route_pair_kl is None
            else worst_route_pair_kl
            <= default_thresholds["max_route_adjacent_pair_kl_divergence"]
            + APPORTIONMENT_EPSILON
        ),
        "generated_prefix_support": coverage_ratio + APPORTIONMENT_EPSILON
        >= default_thresholds["min_prefix_coverage_ratio"],
        "reference_prefix_recall": (
            reference_prefix_recall_ratio + APPORTIONMENT_EPSILON
            >= default_thresholds["min_reference_prefix_recall_ratio"]
        ),
        "route_reference_coverage": (
            None
            if route_rows is None
            else route_reference_coverage_ratio + APPORTIONMENT_EPSILON
            >= default_thresholds["min_route_reference_coverage_ratio"]
        ),
    }
    passed = all(value for value in checks.values() if value is not None)
    metrics: dict[str, object] = {
        "reference_record_count": reference_count,
        "reference_mass": reference_mass,
        "position_basis": position_basis,
        "evaluated_digit_positions": digit_positions,
        "evaluated_pair_positions": pair_positions,
        "prefix_kl_divergence_by_length": prefix_kl_by_length,
        "mean_prefix_kl_divergence": mean_prefix_kl,
        "digit_chi_square_by_position": chi_square_by_position,
        "digit_reduced_chi_square_by_position": reduced_chi_square_by_position,
        "mean_digit_reduced_chi_square": mean_reduced_chi_square,
        "prefix_coverage_by_length": prefix_coverage_by_length,
        "prefix_coverage_ratio": coverage_ratio,
        "generated_prefix_support_ratio": coverage_ratio,
        "weighted_generated_prefix_support_ratio": weighted_generated_support_ratio,
        "reference_prefix_recall_ratio": reference_prefix_recall_ratio,
        "route_reference_coverage_ratio": route_reference_coverage_ratio,
        "route_quality_by_key": route_quality_by_key,
        "worst_route_digit_reduced_chi_square": worst_route_digit_chi_square,
        "worst_route_adjacent_pair_kl_divergence": worst_route_pair_kl,
        "adjacent_pair_kl_divergence_by_position": adjacent_pair_kl_by_position,
        "mean_adjacent_pair_kl_divergence": mean_adjacent_pair_kl,
    }
    return {
        "status": "pass" if passed else "fail",
        "decision": "operational_pass" if passed else "operational_fail",
        "decision_scope": "operational_heuristic",
        "statistically_calibrated": False,
        "generalization_validated": False,
        "passed": passed,
        "reason": None,
        "threshold_interpretation": (
            "configured operational heuristics; not calibrated p-values or "
            "confidence guarantees"
        ),
        "checks": checks,
        "thresholds": default_thresholds,
        "threshold_profile": MODEL_AUDIT_THRESHOLD_PROFILE,
        "threshold_profile_batch_size": profile_batch_size,
        "threshold_profile_applicable": threshold_profile_applicable,
        "metrics": metrics,
    }


def compare_model_quality_audits(
    per_position_audit: Mapping[str, object],
    markov_audit: Mapping[str, object],
) -> dict[str, object]:
    """Compare all reported quality dimensions; negative loss deltas are better."""
    if (
        per_position_audit.get("status") not in {"pass", "fail"}
        or markov_audit.get("status") not in {"pass", "fail"}
    ):
        return {
            "comparable": False,
            "reason": "one or both audits lack an evaluable reference corpus",
            "delta_markov_minus_per_position": {},
            "markov_improved": False,
        }
    baseline = per_position_audit["metrics"]
    candidate = markov_audit["metrics"]
    if not isinstance(baseline, Mapping) or not isinstance(candidate, Mapping):
        raise ValueError("audit results do not contain metric mappings")

    lower_is_better = (
        "mean_prefix_kl_divergence",
        "mean_digit_reduced_chi_square",
        "mean_adjacent_pair_kl_divergence",
    )
    if any(
        baseline.get(name) is None or candidate.get(name) is None
        for name in (*lower_is_better, "prefix_coverage_ratio")
    ):
        return {
            "comparable": False,
            "reason": "the configured identifier length has no comparable pair metric",
            "delta_markov_minus_per_position": {},
            "markov_improved": False,
        }
    deltas = {
        name: float(candidate[name]) - float(baseline[name])
        for name in lower_is_better
    }
    coverage_delta = float(candidate["prefix_coverage_ratio"]) - float(
        baseline["prefix_coverage_ratio"]
    )
    marginal_not_worse = (
        deltas["mean_digit_reduced_chi_square"] <= APPORTIONMENT_EPSILON
    )
    correlation_improved = (
        deltas["mean_adjacent_pair_kl_divergence"]
        < -APPORTIONMENT_EPSILON
    )
    prefix_fit_not_worse = (
        deltas["mean_prefix_kl_divergence"] <= APPORTIONMENT_EPSILON
    )
    coverage_not_worse = coverage_delta >= -APPORTIONMENT_EPSILON
    candidate_passed = markov_audit.get("status") == "pass"
    return {
        "comparable": True,
        "reason": None,
        "delta_markov_minus_per_position": {
            **deltas,
            "prefix_coverage_ratio": coverage_delta,
        },
        "markov_marginal_fit_not_worse": marginal_not_worse,
        "markov_correlation_fit_improved": correlation_improved,
        "markov_prefix_fit_not_worse": prefix_fit_not_worse,
        "markov_coverage_not_worse": coverage_not_worse,
        "markov_candidate_passed": candidate_passed,
        "markov_improved": (
            candidate_passed
            and marginal_not_worse
            and correlation_improved
            and prefix_fit_not_worse
            and coverage_not_worse
        ),
    }


def summarize_model_comparison_trials(
    comparisons: Sequence[Mapping[str, object]],
    *,
    expected_trials: int,
) -> dict[str, object]:
    """Summarize paired trials without hiding a large aggregate regression."""
    if type(expected_trials) is not int or expected_trials < 3:
        raise ValueError("expected_trials must be an integer of at least three")
    if len(comparisons) != expected_trials:
        raise ValueError("comparisons must contain exactly expected_trials items")
    delta_rows = [
        comparison["delta_markov_minus_per_position"]
        for comparison in comparisons
        if comparison.get("comparable")
    ]
    comparable_trials = len(delta_rows)
    improved_trials = sum(
        bool(comparison.get("markov_improved")) for comparison in comparisons
    )
    metric_names = (
        "mean_prefix_kl_divergence",
        "mean_digit_reduced_chi_square",
        "mean_adjacent_pair_kl_divergence",
        "prefix_coverage_ratio",
    )
    mean_deltas = {
        name: math.fsum(float(row[name]) for row in delta_rows) / comparable_trials
        for name in metric_names
    } if comparable_trials else {}
    improvement_rate = improved_trials / expected_trials
    loss_metrics = metric_names[:3]
    aggregate_loss_not_worse = bool(mean_deltas) and all(
        mean_deltas[name] <= APPORTIONMENT_EPSILON for name in loss_metrics
    )
    aggregate_coverage_not_worse = bool(mean_deltas) and (
        mean_deltas["prefix_coverage_ratio"] >= -APPORTIONMENT_EPSILON
    )
    aggregate_not_worse = (
        aggregate_loss_not_worse and aggregate_coverage_not_worse
    )
    return {
        "trials": expected_trials,
        "comparable_trials": comparable_trials,
        "improved_trials": improved_trials,
        "improvement_rate": improvement_rate,
        "mean_delta_markov_minus_per_position": mean_deltas,
        "aggregate_loss_not_worse": aggregate_loss_not_worse,
        "aggregate_coverage_not_worse": aggregate_coverage_not_worse,
        "aggregate_not_worse": aggregate_not_worse,
        "stable_improvement": (
            comparable_trials == expected_trials
            and improvement_rate >= 0.80
            and aggregate_not_worse
        ),
    }


def compare_digit_models_over_trials(
    plan: RoutingPlan,
    date_weights: dict[str, float],
    observations: Sequence[tuple[str, str, float]],
    *,
    reference: Mapping[str, object],
    digit_models: dict[str, list[list[float]]],
    markov_models: Mapping[str, DigitMarkovModel],
    seed: int | str | bytes | None,
    trials: int = MODEL_COMPARISON_TRIALS,
    constrained_prefixes: Sequence[str] = (),
    prefix_cap_fraction: float | None = None,
) -> dict[str, object]:
    """Run repeated paired batches before labeling a sampler improvement."""
    if type(trials) is not int or trials < 3:
        raise ValueError("model comparison requires at least three trials")
    comparisons: list[dict[str, object]] = []
    for trial in range(trials):
        trial_seed = None if seed is None else f"{seed}:comparison:{trial}"
        markov_rng = random.Random(trial_seed)
        baseline_rng = random.Random(trial_seed)
        markov_routes: list[tuple[int, str]] = []
        baseline_routes: list[tuple[int, str]] = []
        markov_records = execute_routing_plan(
            plan,
            date_weights,
            markov_rng,
            digit_models=digit_models,
            markov_models=markov_models,
            constrained_prefixes=constrained_prefixes,
            prefix_cap_fraction=prefix_cap_fraction,
            routing_keys_out=markov_routes,
        )
        baseline_records = execute_routing_plan(
            plan,
            date_weights,
            baseline_rng,
            digit_models=digit_models,
            constrained_prefixes=constrained_prefixes,
            prefix_cap_fraction=prefix_cap_fraction,
            routing_keys_out=baseline_routes,
        )
        comparison = compare_model_quality_audits(
            audit_model_quality(
                baseline_records,
                observations,
                reference=reference,
                routing_keys=baseline_routes,
            ),
            audit_model_quality(
                markov_records,
                observations,
                reference=reference,
                routing_keys=markov_routes,
            ),
        )
        comparisons.append(comparison)
    return summarize_model_comparison_trials(
        comparisons,
        expected_trials=trials,
    )


def enforce_model_quality_gate(
    audit: Mapping[str, object],
    *,
    required: bool = REQUIRE_MODEL_QUALITY_PASS,
) -> None:
    """Reject failed or unevaluable batches before the output is replaced."""
    if type(required) is not bool:
        raise ValueError("required must be a boolean")
    profile_applicable = bool(audit.get("threshold_profile_applicable", True))
    if required and (
        audit.get("status") != "pass" or not profile_applicable
    ):
        raise RuntimeError(
            "model quality gate rejected the batch before output replacement: "
            f"status={audit.get('status')!r}, checks={audit.get('checks')!r}, "
            f"reason={audit.get('reason')!r}, "
            f"threshold_profile_applicable={profile_applicable!r}"
        )


def atomic_write_records(
    output_path: str | Path, records: Sequence[str], rng: random.Random
) -> Path:
    dest = Path(output_path).resolve()
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f"{dest.name}.{os.getpid()}.{rng.randrange(1_000_000)}.tmp")
    try:
        with tmp.open("w", encoding="utf-8") as handle:
            handle.write("\n".join(records) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, dest)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
    return dest


def attach_routing_metadata(
    records: Sequence[str], routing_keys: Sequence[tuple[int, str]]
) -> list[str]:
    """Keep the preassigned route beside each emitted card without storing CVV elsewhere."""
    if len(records) != len(routing_keys):
        raise ValueError("routing_keys must align one-for-one with records")
    routed_records: list[str] = []
    for index, (record, route) in enumerate(zip(records, routing_keys)):
        parts = record.split("|")
        if len(parts) != 4:
            raise ValueError(f"record[{index}] must have card|MM|YYYY|CVV format")
        card_number = parts[0]
        route_length, route_prefix = route
        if (
            type(route_length) is not int
            or type(route_prefix) is not str
            or route_length != len(route_prefix)
            or not _is_ascii_digits(route_prefix)
            or not card_number.startswith(route_prefix)
        ):
            raise ValueError(f"routing_keys[{index}] does not match its record")
        routed_records.append(
            f"{record}|{route_length}|{route_prefix}"
        )
    return routed_records


# =====================================================================
# 6. MAIN — MULTI-LENGTH POSITIVE-SUPPORT ORCHESTRATOR
# =====================================================================
if __name__ == "__main__":
    if SUCCESS_LOG_DUPLICATE_POLICY not in {"keep_events", "deduplicate_rows"}:
        raise RuntimeError("unsupported success-log duplicate policy")
    raw_observations, _raw_date_weights = load_success_observations(
        SUCCESS_LOG_PATH,
        recency_mode=RECENCY_MODE,
        halflife_events=RECENCY_HALFLIFE_EVENTS,
    )
    duplicate_rows = duplicate_observation_count(raw_observations)
    if SUCCESS_LOG_DUPLICATE_POLICY == "deduplicate_rows":
        seen_rows: set[tuple[str, str]] = set()
        observations = []
        for row in raw_observations:
            key = (row[0], row[1])
            if key in seen_rows:
                continue
            seen_rows.add(key)
            observations.append(row)
    else:
        observations = raw_observations
    attempt_events = load_attempt_events(
        ATTEMPT_EVENTS_PATH,
        recency_mode=RECENCY_MODE,
        halflife_events=RECENCY_HALFLIFE_EVENTS,
    )
    training_observations, validation_observations = (
        split_training_validation_observations(observations)
    )
    training_cards = {row[0] for row in training_observations}
    validation_cards = {row[0] for row in validation_observations}
    overlapping_cards = training_cards & validation_cards
    if overlapping_cards:
        raise RuntimeError(
            "training/validation card-identity leakage escaped split validation"
        )
    # Mutating the epoch is deliberately delayed until all data prerequisites
    # have passed, so an unevaluable run does not consume a reproducibility id.
    batch_epoch = next_batch_epoch()
    run_seed = (
        None
        if RANDOM_SEED is None
        else f"{RANDOM_SEED}:{batch_epoch}"
    )
    master_rng = random.Random(run_seed)

    print("🚀 UZBEKISTAN positive-support + attempt-route feedback + V8 apportionment")
    print(f"   epoch={batch_epoch}  budget={TOTAL_CARDS}")
    print(f"   reproducibility_seed={run_seed!r}")
    date_weight_counter = observation_date_weights(training_observations)
    discounted_mass = discounted_observation_mass(observations)
    weighted_ess = statistical_effective_sample_size(observations)
    print(
        f"📊 Valid positive observations: {len(observations)} "
        f"(discounted mass={discounted_mass:.2f}, Kish ESS={weighted_ess:.2f})"
    )
    print(
        f"   training={len(training_observations)}  "
        f"validation_holdout={len(validation_observations)}  "
        f"duplicate_policy={SUCCESS_LOG_DUPLICATE_POLICY} "
        f"(repeated_rows={duplicate_rows})"
    )
    print(
        f"   unique_cards: training={len(training_cards)}  "
        f"validation={len(validation_cards)}  overlap={len(overlapping_cards)}"
    )
    if attempt_events:
        print(
            f"📋 Valid attempt events: {len(attempt_events)} "
            "(PAN-free exact-route feedback enabled)"
        )
    else:
        print(
            "ℹ️ attempt_events.jsonl is empty or missing; using exact "
            "positive-only compatibility behavior."
        )

    training_mass = discounted_observation_mass(training_observations)
    selection_prior_strength = adaptive_prior_strength(training_mass)

    primary_routing_length, eligible_by_len, grouped_counts, prefix_weight_map = (
        build_success_max_inventory(
            training_observations,
            allocation_epoch=batch_epoch,
            prior_strength=selection_prior_strength,
        )
    )
    grouped_counts, attempt_feedback = apply_attempt_route_feedback(
        grouped_counts,
        attempt_events,
        recency_mode=RECENCY_MODE,
        halflife_events=RECENCY_HALFLIFE_EVENTS,
    )
    diagnostic_inventory = {
        length: [
            (prefix, prefix_weight_map.get(prefix, 0.0))
            for prefix in prefixes
        ]
        for length, prefixes in eligible_by_len.items()
    }
    _, retained_evidence_mass, omitted_evidence_mass = (
        partition_multiresolution_evidence(
            training_observations,
            diagnostic_inventory,
        )
    )
    prior_strength = adaptive_prior_strength(retained_evidence_mass)
    date_weights = build_date_weight_map(date_weight_counter)
    all_routing_prefixes = [
        prefix
        for prefixes in eligible_by_len.values()
        for prefix in prefixes
    ]
    digit_models, markov_models = build_digit_model_bundle(
        training_observations,
        all_routing_prefixes,
        order=DIGIT_MODEL_MARKOV_ORDER,
    )

    requested_item_cap = adaptive_item_cap(TOTAL_CARDS)
    prefix_count = sum(len(prefixes) for prefixes in eligible_by_len.values())
    if TOTAL_CARDS < prefix_count:
        raise RuntimeError(
            "routing budget cannot explore every selected multi-length key"
        )
    item_cap = relax_item_cap_for_feasibility(
        TOTAL_CARDS,
        prefix_count,
        requested_item_cap,
    )
    minimum_length = min(ROUTING_LENGTH_CANDIDATES)
    # The structural prior mildly favors longer BINs. Its exploration budget is
    # raised only as far as needed to give every selected key one allocation.
    length_prior_by_len = {
        length: math.exp(
            LENGTH_PRIOR_LOG_BONUS * (length - minimum_length)
        )
        for length in eligible_by_len
    }
    total_length_prior = math.fsum(length_prior_by_len.values())
    minimum_key_prior = min(
        length_prior_by_len[length]
        / total_length_prior
        / len(prefixes)
        for length, prefixes in eligible_by_len.items()
    )
    required_explore_budget = int(
        math.ceil((1.0 + 1e-12) / minimum_key_prior)
    )
    if required_explore_budget > TOTAL_CARDS:
        raise RuntimeError(
            "routing budget cannot cover the length-prior-weighted inventory"
        )
    exploration_fraction = max(
        EXPLORATION_FRACTION,
        required_explore_budget / TOTAL_CARDS,
    )

    config = PositiveOnlyRoutingConfig(
        prior_strength=prior_strength,
        exploration_fraction=exploration_fraction,
        temperature=TEMPERATURE,
        length_prior_by_len=length_prior_by_len,
        routing_budget=TOTAL_CARDS,
        max_item_cap_int=item_cap,
    )

    kernel = PositiveOnlyRoutingKernel(
        eligible_by_len=eligible_by_len,
        config=config,
    )
    plan = kernel.plan(
        grouped=grouped_counts,
        allocation_epoch=batch_epoch,
    )
    if plan.budget != TOTAL_CARDS:
        raise RuntimeError(
            f"routing plan budget mismatch: expected {TOTAL_CARDS}, got {plan.budget}"
        )
    missing_exploration_keys = [
        key for key, count in plan.explore_by_key.items() if count <= 0
    ]
    if missing_exploration_keys:
        raise RuntimeError(
            "exploration failed to cover selected routing keys: "
            f"{missing_exploration_keys!r}"
        )
    allocations_by_length = {
        length: sum(
            count
            for (key_length, _prefix), count in plan.total_by_key.items()
            if key_length == length
        )
        for length in ROUTING_LENGTH_CANDIDATES
    }
    missing_lengths = [
        length
        for length, count in allocations_by_length.items()
        if count <= 0
    ]
    if missing_lengths:
        raise RuntimeError(
            f"routing plan omitted required lengths: {missing_lengths!r}"
        )

    # The emitted batch has its own deterministic RNG. Baseline work is opt-in.
    markov_rng = random.Random()
    markov_rng.setstate(master_rng.getstate())

    # Branch enforcement must remain immediately before plan execution.
    plan = enforce_parent_child_cap(
        plan,
        max_fraction=MAX_ITEM_CAP_FRACTION,
        item_cap=config.max_item_cap_int,
    )
    record_routes: list[tuple[int, str]] = []
    records = execute_routing_plan(
        plan,
        date_weights,
        markov_rng,
        digit_models=digit_models,
        markov_models=markov_models,
        constrained_prefixes=all_routing_prefixes,
        prefix_cap_fraction=MAX_ITEM_CAP_FRACTION,
        routing_keys_out=record_routes,
    )
    audit_stats = audit_batch_results(records, plan.budget)
    prefix_cap_stats = audit_batch_prefix_caps(
        records,
        all_routing_prefixes,
        MAX_ITEM_CAP_FRACTION,
    )
    audit_reference = build_model_audit_reference(
        validation_observations,
        routing_prefixes=all_routing_prefixes,
    )
    model_quality = audit_model_quality(
        records,
        validation_observations,
        reference=audit_reference,
        routing_keys=record_routes,
        expected_batch_size=plan.budget,
    )
    model_comparison: dict[str, object] | None = None
    if ENABLE_MODEL_COMPARISON:
        model_comparison = compare_digit_models_over_trials(
            plan,
            date_weights,
            validation_observations,
            reference=audit_reference,
            digit_models=digit_models,
            markov_models=markov_models,
            seed=run_seed,
            trials=MODEL_COMPARISON_TRIALS,
            constrained_prefixes=all_routing_prefixes,
            prefix_cap_fraction=MAX_ITEM_CAP_FRACTION,
        )

    enforce_model_quality_gate(model_quality)

    output_full_path = Path(__file__).resolve().parent / OUTPUT_FILE_NAME
    saved_dest = atomic_write_records(
        output_full_path,
        attach_routing_metadata(records, record_routes),
        markov_rng,
    )

    # ----- Audit -----
    print("\n" + "=" * 64)
    print("📈 POSITIVE-SUPPORT ROUTING AUDIT (V8 invariants preserved)")
    print("=" * 64)
    print(
        "✔️ Routing lengths      : "
        + ", ".join(f"L{length}" for length in ROUTING_LENGTH_CANDIDATES)
    )
    print(f"✔️ Dominant evidence    : L{primary_routing_length}")
    print(
        "✔️ Eligible prefixes    : "
        + ", ".join(
            f"L{length}={len(eligible_by_len[length])}"
            for length in ROUTING_LENGTH_CANDIDATES
        )
    )
    print(f"✔️ Digit models armed   : {len(digit_models)} prefixes")
    print(f"✔️ Markov models armed  : {len(markov_models)} prefixes")
    print(f"✔️ Date atoms           : {len(date_weights)} (weighted)")
    print(f"✔️ selection prior      : {selection_prior_strength:.2f}")
    print(f"✔️ routing prior        : {prior_strength:.2f}")
    print(f"✔️ Routing evidence mass: {plan.evidence_mass:.6f}")
    print(f"✔️ Retained event mass  : {retained_evidence_mass:.2f}")
    print(f"✔️ Omitted event mass   : {omitted_evidence_mass:.2f}")
    print(f"✔️ exploration_fraction : {config.exploration_fraction}")
    print(f"✔️ temperature          : {config.temperature}")
    print(f"✔️ max_item_cap_int     : {config.max_item_cap_int}")
    if item_cap != requested_item_cap:
        print(
            f"✔️ cap relaxation       : {requested_item_cap} → {item_cap} "
            f"for {prefix_count} prefixes"
        )
    print(
        f"✔️ Plan budget          : {plan.budget} "
        f"(explore={plan.explore_budget}, exploit={plan.exploit_budget})"
    )
    print(
        "✔️ Allocations by length: "
        + ", ".join(
            f"L{length}={allocations_by_length[length]}"
            for length in ROUTING_LENGTH_CANDIDATES
        )
    )
    print(f"✔️ Records written      : {audit_stats['records']}")
    print(f"✔️ Unique cards/IDs     : {audit_stats['unique_cards']}")
    max_materialized_branch = max(
        prefix_cap_stats["counts_by_prefix"].values(), default=0
    )
    print(
        "✔️ Materialized cap     : "
        f"max={max_materialized_branch}/{prefix_cap_stats['cap']}"
    )
    print("✔️ Invariant            : OK (structure + full-branch caps)")
    quality_metrics = model_quality["metrics"]
    print(
        f"{'✔️' if model_quality['status'] == 'pass' else '❌'} "
        f"Model quality gate   : {model_quality['decision'].upper()}"
    )
    print(
        "   prefix KL mean       : "
        f"{quality_metrics['mean_prefix_kl_divergence']:.6f}"
    )
    print(
        "   digit reduced χ² mean: "
        f"{quality_metrics['mean_digit_reduced_chi_square']:.6f}"
    )
    print(
        "   adjacent-pair KL mean: "
        f"{quality_metrics['mean_adjacent_pair_kl_divergence']:.6f}"
    )
    print(
        "   generated support    : "
        f"{quality_metrics['generated_prefix_support_ratio']:.2%}"
    )
    print(
        "   reference recall     : "
        f"{quality_metrics['reference_prefix_recall_ratio']:.2%}"
    )
    print(
        "   route ref coverage   : "
        f"{quality_metrics['route_reference_coverage_ratio']:.2%}"
    )
    print(
        "   independent holdout  : "
        f"n={quality_metrics['reference_record_count']}, "
        f"mass={quality_metrics['reference_mass']:.2f}"
    )
    print(
        "   threshold profile    : "
        f"{model_quality['threshold_profile']} "
        f"(batch={model_quality['threshold_profile_batch_size']}, "
        f"applicable={model_quality['threshold_profile_applicable']})"
    )
    print(
        "   statistical claim   : none "
        "(not calibrated; generalization not validated)"
    )
    if model_comparison is None:
        print("ℹ️ Model comparison     : disabled (no extra baseline batches)")
    else:
        print(
            "ℹ️ Model comparison     : "
            f"{model_comparison['improved_trials']}/"
            f"{model_comparison['trials']} strict improvements; "
            f"stable={model_comparison['stable_improvement']}"
        )
    if attempt_feedback["event_count"]:
        probability = attempt_feedback["global_success_probability"]
        probability_text = "n/a" if probability is None else f"{probability:.2%}"
        print(
            "✔️ Attempt feedback     : "
            f"success={attempt_feedback['success_count']}, "
            f"failure={attempt_feedback['failure_count']}, "
            f"counted={attempt_feedback['event_count']}/"
            f"{attempt_feedback['raw_event_count']}, "
            f"matched={attempt_feedback['matched_event_count']}, "
            f"ignored={attempt_feedback['ignored_event_count']}, "
            f"global posterior={probability_text}, "
            f"applied={attempt_feedback['applied']}"
        )
    else:
        print("ℹ️ Attempt feedback     : empty (positive-only compatibility mode)")
    print(f"✔️ Output               : {saved_dest}")
    print("-" * 64)
    print("🔥 TOP ALLOCATIONS:")
    ranked_plan = sorted(
        plan.total_by_key.items(), key=lambda item: item[1], reverse=True
    )
    for (length, prefix), exact_count in ranked_plan:
        if exact_count <= 0:
            continue
        positive_mass = prefix_weight_map.get(prefix, 0.0)
        tag = " [CAP]" if exact_count >= config.max_item_cap_int else ""
        print(
            f"   + L{length} {prefix:<12} → {exact_count:>2} cards "
            f"({exact_count / plan.budget * 100:5.1f}%)  "
            f"positive_mass={positive_mass:.1f}{tag}"
        )
    print("-" * 64)
    top_dates = sorted(date_weights.items(), key=lambda item: item[1], reverse=True)[:6]
    print("📅 TOP DATE WEIGHTS:", ", ".join(f"{d}={w:.1f}" for d, w in top_dates))
    print("=" * 64)
