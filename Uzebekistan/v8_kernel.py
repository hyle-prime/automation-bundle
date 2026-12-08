from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from decimal import Decimal, ROUND_CEILING, localcontext
from functools import cmp_to_key
from math import exp, fsum, gcd, isfinite, log, log1p
from sys import float_info
from types import MappingProxyType
from typing import Hashable, TypeVar

KeyT = TypeVar("KeyT", bound=Hashable)
SubnetKey = tuple[int, str]

_MAX_SAFE_INTEGER = (1 << 63) - 1
_MAX_EXACT_FLOAT_INTEGER = 1 << 53
_MAX_PREFIX_LENGTH = 128
_MIN_NORMAL = float_info.min


class RoutingKernelError(Exception):
    """Base class for validation, feasibility, and invariant failures."""


class InputValidationError(RoutingKernelError):
    """An external input is outside the accepted contract."""


class NumericEnvelopeError(InputValidationError):
    """A number is non-finite, subnormal, or outside the numeric envelope."""


class InfeasibleAllocationError(RoutingKernelError):
    """The requested integer budget cannot fit inside the supplied caps."""


class KernelInvariantError(RoutingKernelError):
    """An internal postcondition failed."""


def _require_exact_int(name: str, value: object, lower: int, upper: int) -> int:
    if type(value) is not int:
        raise InputValidationError(
            f"{name} must be a built-in int; bool and float are rejected"
        )
    if value < lower or value > upper:
        raise NumericEnvelopeError(f"{name} must be in [{lower}, {upper}]")
    return value


def _as_finite_normal_float(
    name: str, value: object, *, allow_zero: bool
) -> float:
    if type(value) not in (int, float):
        raise InputValidationError(f"{name} must be a built-in int or float")
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise NumericEnvelopeError(
            f"{name} is not representable as binary64"
        ) from exc
    if not isfinite(result):
        raise NumericEnvelopeError(f"{name} must be finite")
    magnitude = abs(result)
    if 0.0 < magnitude < _MIN_NORMAL:
        raise NumericEnvelopeError(f"{name} must not be a subnormal float")
    if result == 0.0 and not allow_zero:
        raise NumericEnvelopeError(f"{name} must be non-zero")
    return result


def _positive_normal_float(name: str, value: object) -> float:
    result = _as_finite_normal_float(name, value, allow_zero=False)
    if result <= 0.0:
        raise NumericEnvelopeError(f"{name} must be > 0")
    return result


def _closed_unit_float(name: str, value: object) -> float:
    result = _as_finite_normal_float(name, value, allow_zero=True)
    if result < 0.0 or result > 1.0:
        raise NumericEnvelopeError(f"{name} must be in [0, 1]")
    return result


def _bounded_nonnegative_float(name: str, value: object, upper: float) -> float:
    result = _as_finite_normal_float(name, value, allow_zero=True)
    if result < 0.0 or result > upper:
        raise NumericEnvelopeError(f"{name} must be in [0, {upper}]")
    return result


def _sample_keys(
    keys: set[Hashable] | frozenset[Hashable], limit: int = 8
) -> tuple[Hashable, ...]:
    return tuple(sorted(keys, key=repr)[:limit])


def _require_same_keys(
    name: str,
    actual: set[Hashable] | frozenset[Hashable],
    expected: set[Hashable] | frozenset[Hashable],
) -> None:
    if actual == expected:
        return
    unknown = actual - expected
    missing = expected - actual
    raise InputValidationError(
        f"{name} key set mismatch: unknown_count={len(unknown)}, "
        f"unknown_sample={_sample_keys(unknown)!r}, missing_count={len(missing)}, "
        f"missing_sample={_sample_keys(missing)!r}"
    )


def _normalize_strict_positive_weights(
    weights: Mapping[KeyT, float],
) -> dict[KeyT, float]:
    if not isinstance(weights, Mapping) or not weights:
        raise InputValidationError("weights must be a non-empty Mapping")

    clean: dict[KeyT, float] = {}
    for index, (key, value) in enumerate(weights.items()):
        clean[key] = _positive_normal_float(f"weights[{index}]", value)

    scale = max(clean.values())
    scaled: dict[KeyT, float] = {}
    for key, value in clean.items():
        candidate = value / scale
        if candidate == 0.0 or candidate < _MIN_NORMAL:
            raise NumericEnvelopeError(
                "weight dynamic range exceeds normal binary64"
            )
        scaled[key] = candidate

    denominator = fsum(scaled.values())
    if not isfinite(denominator) or denominator <= 0.0:
        raise KernelInvariantError("positive-weight normalization failed")

    normalized: dict[KeyT, float] = {}
    for key, value in scaled.items():
        candidate = value / denominator
        if candidate == 0.0 or candidate < _MIN_NORMAL or not isfinite(candidate):
            raise NumericEnvelopeError(
                "normalized weight is not a positive normal binary64"
            )
        normalized[key] = candidate
    return normalized


def _ceil_decimal_fraction_of_integer(fraction: float, value: int) -> int:
    """Apply ceil to the human-facing decimal spelling of a configured rate."""
    with localcontext() as context:
        context.prec = 64
        product = Decimal(str(fraction)) * Decimal(value)
        result = int(product.to_integral_value(rounding=ROUND_CEILING))
    if result < 0 or result > value:
        raise KernelInvariantError("fractional budget escaped [0, budget]")
    return result


def _default_length_priors() -> dict[int, float]:
    return {8: 1.0, 9: 1.5, 10: 2.0, 11: 2.5}


@dataclass(frozen=True, slots=True)
class PositiveOnlyRoutingConfig:
    prior_strength: float = 20.0
    exploration_fraction: float = 0.20
    temperature: float = 1.50
    length_prior_by_len: Mapping[int, float] = field(
        default_factory=_default_length_priors
    )
    routing_budget: int = 200
    max_item_cap_int: int = 30
    max_total_success_count: int = _MAX_SAFE_INTEGER
    max_eligible_items: int = 4096
    max_input_records: int = 100_000

    @property
    def max_total_evidence_count(self) -> int:
        """Compatibility-safe name for the integer pseudo-count limit."""
        return self.max_total_success_count

    def __hash__(self) -> int:
        return hash(
            (
                self.prior_strength,
                self.exploration_fraction,
                self.temperature,
                tuple(sorted(self.length_prior_by_len.items())),
                self.routing_budget,
                self.max_item_cap_int,
                self.max_total_success_count,
                self.max_eligible_items,
                self.max_input_records,
            )
        )

    def __post_init__(self) -> None:
        alpha = _positive_normal_float("prior_strength", self.prior_strength)
        epsilon = _closed_unit_float(
            "exploration_fraction", self.exploration_fraction
        )
        temperature = _positive_normal_float("temperature", self.temperature)
        if temperature < 1.0:
            raise NumericEnvelopeError("temperature must be >= 1")
        inverse_temperature = 1.0 / temperature
        if inverse_temperature == 0.0 or inverse_temperature < _MIN_NORMAL:
            raise NumericEnvelopeError(
                "1 / temperature must remain a positive normal binary64"
            )

        budget = _require_exact_int(
            "routing_budget", self.routing_budget, 0, _MAX_EXACT_FLOAT_INTEGER
        )
        max_cap = _require_exact_int(
            "max_item_cap_int", self.max_item_cap_int, 1, _MAX_SAFE_INTEGER
        )
        max_total = _require_exact_int(
            "max_total_success_count",
            self.max_total_success_count,
            0,
            _MAX_SAFE_INTEGER,
        )
        max_items = _require_exact_int(
            "max_eligible_items", self.max_eligible_items, 1, _MAX_SAFE_INTEGER
        )
        max_records = _require_exact_int(
            "max_input_records", self.max_input_records, 1, _MAX_SAFE_INTEGER
        )
        if budget > max_cap * max_items:
            raise InfeasibleAllocationError(
                "routing_budget exceeds the maximum inventory capacity envelope"
            )

        if not isinstance(self.length_prior_by_len, Mapping):
            raise InputValidationError("length_prior_by_len must be a Mapping")
        copied_priors: dict[int, float] = {}
        for index, (length, prior) in enumerate(
            self.length_prior_by_len.items()
        ):
            checked_length = _require_exact_int(
                f"length_prior_by_len key[{index}]",
                length,
                0,
                _MAX_PREFIX_LENGTH,
            )
            copied_priors[checked_length] = _positive_normal_float(
                f"length_prior_by_len[{checked_length}]", prior
            )

        object.__setattr__(self, "prior_strength", alpha)
        object.__setattr__(self, "exploration_fraction", epsilon)
        object.__setattr__(self, "temperature", temperature)
        object.__setattr__(
            self, "length_prior_by_len", MappingProxyType(copied_priors)
        )
        object.__setattr__(self, "routing_budget", budget)
        object.__setattr__(self, "max_item_cap_int", max_cap)
        object.__setattr__(self, "max_total_success_count", max_total)
        object.__setattr__(self, "max_eligible_items", max_items)
        object.__setattr__(self, "max_input_records", max_records)


def _integerize_positive_binary64_weights(
    clean_weights: Mapping[KeyT, float],
) -> dict[KeyT, int]:
    ratios: list[tuple[KeyT, int, int]] = []
    largest_denominator_power = 0
    for key, weight in clean_weights.items():
        numerator, denominator = weight.as_integer_ratio()
        denominator_power = denominator.bit_length() - 1
        if denominator != 1 << denominator_power:
            raise KernelInvariantError(
                "binary64 denominator is not a power of two"
            )
        ratios.append((key, numerator, denominator_power))
        largest_denominator_power = max(
            largest_denominator_power, denominator_power
        )

    integer_weights: dict[KeyT, int] = {}
    common_divisor = 0
    for key, numerator, denominator_power in ratios:
        integer_weight = numerator << (
            largest_denominator_power - denominator_power
        )
        integer_weights[key] = integer_weight
        common_divisor = gcd(common_divisor, integer_weight)

    if common_divisor > 1:
        integer_weights = {
            key: value // common_divisor
            for key, value in integer_weights.items()
        }
    return integer_weights


def _capped_hamilton_from_integer_weights(
    budget: int,
    integer_weights: Mapping[KeyT, int],
    caps: Mapping[KeyT, int],
    order: Sequence[KeyT],
    *,
    tie_break_epoch: int = 0,
) -> dict[KeyT, int]:
    checked_tie_epoch = _require_exact_int(
        "tie_break_epoch", tie_break_epoch, 0, _MAX_SAFE_INTEGER
    )
    total_cap = sum(caps[key] for key in order)
    if total_cap < budget:
        raise InfeasibleAllocationError(
            f"sum(caps)={total_cap} is smaller than budget={budget}"
        )

    allocation = {key: 0 for key in order}
    if budget == 0:
        return allocation
    if any(integer_weights[key] <= 0 for key in order):
        raise KernelInvariantError("integerized weight must be positive")

    position = {key: index for index, key in enumerate(order)}
    active = [key for key in order if caps[key] > 0]
    if not active:
        raise KernelInvariantError(
            "capacity vanished despite a successful feasibility check"
        )

    remaining_budget = budget
    remaining_weight = sum(integer_weights[key] for key in active)
    first_uncapped = 0
    cap_is_binding = any(
        budget * integer_weights[key] > caps[key] * remaining_weight
        for key in active
    )

    if cap_is_binding:
        def compare_cap_ratios(left: KeyT, right: KeyT) -> int:
            left_cross = caps[left] * integer_weights[right]
            right_cross = caps[right] * integer_weights[left]
            if left_cross < right_cross:
                return -1
            if left_cross > right_cross:
                return 1
            return position[left] - position[right]

        active.sort(key=cmp_to_key(compare_cap_ratios))
        while first_uncapped < len(active) and remaining_budget > 0:
            key = active[first_uncapped]
            if (
                remaining_budget * integer_weights[key]
                <= caps[key] * remaining_weight
            ):
                break
            allocation[key] = caps[key]
            remaining_budget -= caps[key]
            remaining_weight -= integer_weights[key]
            first_uncapped += 1

    if remaining_budget > 0:
        residual_keys = active[first_uncapped:]
        if not residual_keys or remaining_weight <= 0:
            raise KernelInvariantError(
                "positive residual budget has no positive-weight recipient"
            )

        final_budget = remaining_budget
        floor_sum = 0
        ranked_remainders: list[tuple[int, int, KeyT]] = []
        for key in residual_keys:
            lower_quota, remainder_numerator = divmod(
                final_budget * integer_weights[key], remaining_weight
            )
            if lower_quota > caps[key]:
                raise KernelInvariantError(
                    "water-level scan left a cap-violating lower quota"
                )
            allocation[key] = lower_quota
            floor_sum += lower_quota
            ranked_remainders.append(
                (remainder_numerator, position[key], key)
            )

        units_left = final_budget - floor_sum
        ranked_remainders.sort(key=lambda item: (-item[0], item[1]))
        tie_rotated_remainders: list[tuple[int, int, KeyT]] = []
        start = 0
        while start < len(ranked_remainders):
            end = start + 1
            while (
                end < len(ranked_remainders)
                and ranked_remainders[end][0]
                == ranked_remainders[start][0]
            ):
                end += 1
            group = ranked_remainders[start:end]
            if len(group) > 1:
                offset = checked_tie_epoch % len(group)
                group = group[offset:] + group[:offset]
            tie_rotated_remainders.extend(group)
            start = end
        for _, _, key in tie_rotated_remainders:
            if units_left == 0:
                break
            if allocation[key] < caps[key]:
                allocation[key] += 1
                units_left -= 1
        if units_left != 0:
            raise KernelInvariantError(
                "largest-remainder phase could not place every unit"
            )

    allocated = sum(allocation.values())
    if allocated != budget:
        raise KernelInvariantError(
            f"allocation sum {allocated} differs from budget {budget}"
        )
    if any(
        allocation[key] < 0 or allocation[key] > caps[key] for key in order
    ):
        raise KernelInvariantError("allocation violated a cap")
    return allocation


def _integer_apportionment(
    budget: int,
    weights: Mapping[KeyT, float],
    caps: Mapping[KeyT, int],
    *,
    tie_break_epoch: int = 0,
) -> dict[KeyT, int]:
    """Capped Hamilton apportionment with deterministic within-tie rotation."""
    checked_budget = _require_exact_int(
        "budget", budget, 0, _MAX_SAFE_INTEGER
    )
    if not isinstance(weights, Mapping):
        raise InputValidationError("weights must be a Mapping")
    if not isinstance(caps, Mapping):
        raise InputValidationError("caps must be a Mapping")

    order = list(weights.keys())
    _require_same_keys("caps", set(caps.keys()), set(order))
    if not order:
        if checked_budget == 0:
            return {}
        raise InfeasibleAllocationError(
            "a positive budget cannot be allocated to an empty inventory"
        )

    clean_weights: dict[KeyT, float] = {}
    clean_caps: dict[KeyT, int] = {}
    for index, key in enumerate(order):
        clean_weights[key] = _positive_normal_float(
            f"weights[{index}]", weights[key]
        )
        clean_caps[key] = _require_exact_int(
            f"caps[{index}]", caps[key], 0, _MAX_SAFE_INTEGER
        )

    integer_weights = _integerize_positive_binary64_weights(clean_weights)
    return _capped_hamilton_from_integer_weights(
        checked_budget,
        integer_weights,
        clean_caps,
        order,
        tie_break_epoch=tie_break_epoch,
    )


def _validated_nonnegative_int_mapping(
    name: str, values: Mapping[SubnetKey, int]
) -> dict[SubnetKey, int]:
    if not isinstance(values, Mapping):
        raise InputValidationError(f"{name} must be a Mapping")
    return {
        key: _require_exact_int(
            f"{name}[{index}]", value, 0, _MAX_SAFE_INTEGER
        )
        for index, (key, value) in enumerate(values.items())
    }


@dataclass(frozen=True, slots=True)
class RoutingPlan:
    budget: int
    explore_budget: int
    exploit_budget: int
    allocation_epoch: int
    observed_success_count: int
    explore_by_key: Mapping[SubnetKey, int]
    exploit_by_key: Mapping[SubnetKey, int]
    total_by_key: Mapping[SubnetKey, int]
    caps_by_key: Mapping[SubnetKey, int]
    observed_evidence_mass: float | None = None

    @property
    def rounded_evidence_mass(self) -> int:
        """Compatibility-safe name for the integer pseudo-evidence total."""
        return self.observed_success_count

    @property
    def evidence_mass(self) -> float:
        """Exact floating-point evidence mass used by the routing model."""
        return float(self.observed_evidence_mass)

    def __hash__(self) -> int:
        return hash(
            (
                self.budget,
                self.explore_budget,
                self.exploit_budget,
                self.allocation_epoch,
                self.observed_success_count,
                frozenset(self.explore_by_key.items()),
                frozenset(self.exploit_by_key.items()),
                frozenset(self.total_by_key.items()),
                frozenset(self.caps_by_key.items()),
                self.observed_evidence_mass,
            )
        )

    def __post_init__(self) -> None:
        budget = _require_exact_int(
            "budget", self.budget, 0, _MAX_SAFE_INTEGER
        )
        explore_budget = _require_exact_int(
            "explore_budget", self.explore_budget, 0, budget
        )
        exploit_budget = _require_exact_int(
            "exploit_budget", self.exploit_budget, 0, budget
        )
        allocation_epoch = _require_exact_int(
            "allocation_epoch",
            self.allocation_epoch,
            0,
            _MAX_SAFE_INTEGER,
        )
        observed = _require_exact_int(
            "observed_success_count",
            self.observed_success_count,
            0,
            _MAX_SAFE_INTEGER,
        )
        raw_evidence_mass = (
            float(observed)
            if self.observed_evidence_mass is None
            else self.observed_evidence_mass
        )
        evidence_mass = _bounded_nonnegative_float(
            "observed_evidence_mass",
            raw_evidence_mass,
            float(_MAX_SAFE_INTEGER),
        )
        if explore_budget + exploit_budget != budget:
            raise KernelInvariantError("channel budgets do not sum to budget")

        explore = _validated_nonnegative_int_mapping(
            "explore_by_key", self.explore_by_key
        )
        exploit = _validated_nonnegative_int_mapping(
            "exploit_by_key", self.exploit_by_key
        )
        total = _validated_nonnegative_int_mapping(
            "total_by_key", self.total_by_key
        )
        caps = _validated_nonnegative_int_mapping(
            "caps_by_key", self.caps_by_key
        )
        expected_keys = set(total)
        _require_same_keys("explore_by_key", set(explore), expected_keys)
        _require_same_keys("exploit_by_key", set(exploit), expected_keys)
        _require_same_keys("caps_by_key", set(caps), expected_keys)

        if sum(explore.values()) != explore_budget:
            raise KernelInvariantError("explore allocation has the wrong sum")
        if sum(exploit.values()) != exploit_budget:
            raise KernelInvariantError("exploit allocation has the wrong sum")
        if sum(total.values()) != budget:
            raise KernelInvariantError("total allocation has the wrong sum")
        for key in expected_keys:
            if total[key] != explore[key] + exploit[key]:
                raise KernelInvariantError(
                    "total allocation is not channel-additive"
                )
            if total[key] > caps[key]:
                raise KernelInvariantError("total allocation exceeds a cap")

        object.__setattr__(self, "budget", budget)
        object.__setattr__(self, "explore_budget", explore_budget)
        object.__setattr__(self, "exploit_budget", exploit_budget)
        object.__setattr__(self, "allocation_epoch", allocation_epoch)
        object.__setattr__(self, "observed_success_count", observed)
        object.__setattr__(self, "observed_evidence_mass", evidence_mass)
        object.__setattr__(
            self, "explore_by_key", MappingProxyType(explore)
        )
        object.__setattr__(
            self, "exploit_by_key", MappingProxyType(exploit)
        )
        object.__setattr__(self, "total_by_key", MappingProxyType(total))
        object.__setattr__(self, "caps_by_key", MappingProxyType(caps))


def _logaddexp(left: float, right: float) -> float:
    high = max(left, right)
    low = min(left, right)
    return high + log1p(exp(low - high))


def _positive_relative_weights_from_logs(
    log_weights: Mapping[KeyT, float],
) -> dict[KeyT, float]:
    if not log_weights:
        raise InputValidationError("log_weights must not be empty")
    if any(not isfinite(value) for value in log_weights.values()):
        raise NumericEnvelopeError("smoothed routing log-weight is not finite")

    maximum = max(log_weights.values())
    relative: dict[KeyT, float] = {}
    for key, value in log_weights.items():
        candidate = exp(value - maximum)
        if candidate == 0.0 or candidate < _MIN_NORMAL:
            raise NumericEnvelopeError(
                "tempered routing-weight dynamic range exceeds normal binary64"
            )
        if not isfinite(candidate):
            raise KernelInvariantError("max-shifted exponentiation failed")
        relative[key] = candidate
    return relative


@dataclass(frozen=True, slots=True, init=False, eq=False)
class PositiveOnlyRoutingKernel:
    config: PositiveOnlyRoutingConfig
    eligible_by_len: Mapping[int, tuple[str, ...]]
    eligible_keys: tuple[SubnetKey, ...]
    base_prior: Mapping[SubnetKey, float]
    _eligible_key_set: frozenset[SubnetKey]
    _prefix_sets_by_len: Mapping[int, frozenset[str]]
    _log_base_prior: Mapping[SubnetKey, float]
    _base_integer_weights: Mapping[SubnetKey, int]
    _log_prior_strength: float
    _inverse_temperature: float
    _explore_budget: int
    _exploit_budget: int

    def __init__(
        self,
        eligible_by_len: Mapping[int, Sequence[str]],
        config: PositiveOnlyRoutingConfig | None = None,
    ) -> None:
        cfg = PositiveOnlyRoutingConfig() if config is None else config
        if not isinstance(cfg, PositiveOnlyRoutingConfig):
            raise InputValidationError(
                "config must be a PositiveOnlyRoutingConfig instance"
            )
        if not isinstance(eligible_by_len, Mapping) or not eligible_by_len:
            raise InputValidationError(
                "eligible_by_len must be a non-empty Mapping"
            )

        validated_lengths: list[int] = []
        for index, length in enumerate(eligible_by_len.keys()):
            validated_lengths.append(
                _require_exact_int(
                    f"eligible_by_len key[{index}]",
                    length,
                    0,
                    _MAX_PREFIX_LENGTH,
                )
            )

        frozen_inventory: dict[int, tuple[str, ...]] = {}
        prefix_sets: dict[int, frozenset[str]] = {}
        item_count = 0
        for length in sorted(validated_lengths):
            prefixes = eligible_by_len[length]
            if not isinstance(prefixes, Sequence) or isinstance(
                prefixes, (str, bytes, bytearray)
            ):
                raise InputValidationError(
                    f"eligible_by_len[{length}] must be a non-string Sequence"
                )
            checked_prefixes: list[str] = []
            seen: set[str] = set()
            for index, prefix in enumerate(prefixes):
                if type(prefix) is not str or not prefix:
                    raise InputValidationError(
                        f"eligible_by_len[{length}][{index}] must be a "
                        "non-empty built-in str"
                    )
                if prefix in seen:
                    raise InputValidationError(
                        f"duplicate eligible prefix {(length, prefix)!r}"
                    )
                seen.add(prefix)
                checked_prefixes.append(prefix)
            if not checked_prefixes:
                raise InputValidationError(
                    f"eligible_by_len[{length}] must not be empty"
                )
            item_count += len(checked_prefixes)
            if item_count > cfg.max_eligible_items:
                raise NumericEnvelopeError(
                    "eligible inventory exceeds max_eligible_items"
                )
            canonical_prefixes = tuple(sorted(checked_prefixes))
            frozen_inventory[length] = canonical_prefixes
            prefix_sets[length] = frozenset(canonical_prefixes)

        eligible_keys = tuple(
            (length, prefix)
            for length, prefixes in frozen_inventory.items()
            for prefix in prefixes
        )
        raw_length_weights = {
            length: cfg.length_prior_by_len.get(length, 1.0)
            for length in frozen_inventory
        }
        length_distribution = _normalize_strict_positive_weights(
            raw_length_weights
        )
        raw_base_prior = {
            (length, prefix): length_distribution[length] / len(prefixes)
            for length, prefixes in frozen_inventory.items()
            for prefix in prefixes
        }
        base_prior = _normalize_strict_positive_weights(raw_base_prior)
        log_base_prior = {
            key: log(value) for key, value in base_prior.items()
        }
        base_integer_weights = _integerize_positive_binary64_weights(
            base_prior
        )
        explore_budget = _ceil_decimal_fraction_of_integer(
            cfg.exploration_fraction, cfg.routing_budget
        )

        object.__setattr__(self, "config", cfg)
        object.__setattr__(
            self, "eligible_by_len", MappingProxyType(frozen_inventory)
        )
        object.__setattr__(self, "eligible_keys", eligible_keys)
        object.__setattr__(
            self, "base_prior", MappingProxyType(base_prior)
        )
        object.__setattr__(
            self, "_eligible_key_set", frozenset(eligible_keys)
        )
        object.__setattr__(
            self, "_prefix_sets_by_len", MappingProxyType(prefix_sets)
        )
        object.__setattr__(
            self, "_log_base_prior", MappingProxyType(log_base_prior)
        )
        object.__setattr__(
            self,
            "_base_integer_weights",
            MappingProxyType(base_integer_weights),
        )
        object.__setattr__(
            self, "_log_prior_strength", log(cfg.prior_strength)
        )
        object.__setattr__(
            self, "_inverse_temperature", 1.0 / cfg.temperature
        )
        object.__setattr__(self, "_explore_budget", explore_budget)
        object.__setattr__(
            self, "_exploit_budget", cfg.routing_budget - explore_budget
        )

    def _aggregate_counts(
        self, grouped: Mapping[int, Sequence[tuple[str, float]]]
    ) -> tuple[dict[SubnetKey, float], float]:
        if not isinstance(grouped, Mapping):
            raise InputValidationError("grouped must be a Mapping")

        counts = {key: 0.0 for key in self.eligible_keys}
        total = 0.0
        record_count = 0
        for length_index, (length, records) in enumerate(grouped.items()):
            checked_length = _require_exact_int(
                f"grouped key[{length_index}]",
                length,
                0,
                _MAX_PREFIX_LENGTH,
            )
            if checked_length not in self.eligible_by_len:
                raise InputValidationError(
                    f"grouped contains ineligible length {checked_length}"
                )
            if not isinstance(records, Sequence) or isinstance(
                records, (str, bytes, bytearray)
            ):
                raise InputValidationError(
                    f"grouped[{checked_length}] must be a non-string Sequence"
                )

            for record_index, record in enumerate(records):
                record_count += 1
                if record_count > self.config.max_input_records:
                    raise NumericEnvelopeError(
                        "grouped record count exceeds max_input_records"
                    )
                if type(record) is not tuple or len(record) != 2:
                    raise InputValidationError(
                        f"grouped[{checked_length}][{record_index}] must be a "
                        "2-tuple"
                    )
                prefix, raw_count = record
                if type(prefix) is not str:
                    raise InputValidationError(
                        f"grouped[{checked_length}][{record_index}] prefix "
                        "must be a built-in str"
                    )
                key = (checked_length, prefix)
                if prefix not in self._prefix_sets_by_len[checked_length]:
                    raise InputValidationError(
                        f"grouped contains ineligible prefix {key!r}"
                    )
                count = _bounded_nonnegative_float(
                    f"count[{key!r}]",
                    raw_count,
                    float(self.config.max_total_evidence_count),
                )
                next_item_count = counts[key] + count
                next_total = total + count
                if next_item_count > self.config.max_total_evidence_count:
                    raise NumericEnvelopeError(
                        f"aggregated count for {key!r} exceeds "
                        "max_total_evidence_count"
                    )
                if next_total > self.config.max_total_evidence_count:
                    raise NumericEnvelopeError(
                        "total evidence count exceeds max_total_evidence_count"
                    )
                counts[key] = next_item_count
                total = next_total
        return counts, total

    def _validated_caps(
        self, caps_by_key: Mapping[SubnetKey, int] | None
    ) -> dict[SubnetKey, int]:
        if caps_by_key is None:
            return {
                key: self.config.max_item_cap_int
                for key in self.eligible_keys
            }
        if not isinstance(caps_by_key, Mapping):
            raise InputValidationError("caps_by_key must be a Mapping")
        _require_same_keys(
            "caps_by_key",
            set(caps_by_key.keys()),
            self._eligible_key_set,
        )
        return {
            key: _require_exact_int(
                f"caps_by_key[{key!r}]",
                caps_by_key[key],
                0,
                self.config.max_item_cap_int,
            )
            for key in self.eligible_keys
        }

    def _tempered_smoothed_relative_weights(
        self,
        keys: Sequence[SubnetKey],
        counts: Mapping[SubnetKey, float],
    ) -> dict[SubnetKey, float]:
        """Interpolate geometrically between prior and smoothed pseudo-counts."""
        inverse_temperature = self._inverse_temperature
        prior_coefficient = 1.0 - inverse_temperature
        log_weights: dict[SubnetKey, float] = {}
        for key in keys:
            log_prior = self._log_base_prior[key]
            log_prior_pseudocount = self._log_prior_strength + log_prior
            count = counts[key]
            if count == 0:
                log_smoothed_numerator = log_prior_pseudocount
            else:
                log_smoothed_numerator = _logaddexp(
                    log(count), log_prior_pseudocount
                )
            log_weight = (
                prior_coefficient * log_prior
                + inverse_temperature * log_smoothed_numerator
            )
            if not isfinite(log_weight):
                raise NumericEnvelopeError(
                    "tempered smoothed routing log-weight is not finite"
                )
            log_weights[key] = log_weight
        return _positive_relative_weights_from_logs(log_weights)

    def _tempered_posterior_relative_weights(
        self,
        keys: Sequence[SubnetKey],
        counts: Mapping[SubnetKey, float],
    ) -> dict[SubnetKey, float]:
        """Compatibility alias for the former private method name."""
        return self._tempered_smoothed_relative_weights(keys, counts)

    def plan(
        self,
        grouped: Mapping[int, Sequence[tuple[str, float]]],
        caps_by_key: Mapping[SubnetKey, int] | None = None,
        *,
        allocation_epoch: int = 0,
    ) -> RoutingPlan:
        epoch = _require_exact_int(
            "allocation_epoch", allocation_epoch, 0, _MAX_SAFE_INTEGER
        )
        counts, observed_total = self._aggregate_counts(grouped)
        caps = self._validated_caps(caps_by_key)
        budget = self.config.routing_budget
        total_cap = sum(caps.values())
        if total_cap < budget:
            raise InfeasibleAllocationError(
                f"sum(caps)={total_cap} is smaller than "
                f"routing_budget={budget}"
            )

        explore_budget = self._explore_budget
        exploit_budget = self._exploit_budget

        allocation_order = self.eligible_keys

        explore = _capped_hamilton_from_integer_weights(
            explore_budget,
            self._base_integer_weights,
            caps,
            allocation_order,
            tie_break_epoch=epoch,
        )
        residual_caps = {
            key: caps[key] - explore[key] for key in self.eligible_keys
        }
        exploit = {key: 0 for key in self.eligible_keys}
        if exploit_budget > 0:
            available_keys = tuple(
                key
                for key in allocation_order
                if residual_caps[key] > 0
            )
            available_caps = {
                key: residual_caps[key] for key in available_keys
            }
            if sum(available_caps.values()) < exploit_budget:
                raise KernelInvariantError(
                    "explore channel consumed capacity reserved for exploit"
                )
            exploit_weights = self._tempered_smoothed_relative_weights(
                available_keys, counts
            )
            exploit_integer_weights = _integerize_positive_binary64_weights(
                exploit_weights
            )
            apportioned = _capped_hamilton_from_integer_weights(
                exploit_budget,
                exploit_integer_weights,
                available_caps,
                available_keys,
                tie_break_epoch=epoch,
            )
            for key, value in apportioned.items():
                exploit[key] = value

        total = {
            key: explore[key] + exploit[key]
            for key in self.eligible_keys
        }
        if sum(total.values()) != budget:
            raise KernelInvariantError(
                "combined allocation has the wrong sum"
            )
        if any(total[key] > caps[key] for key in self.eligible_keys):
            raise KernelInvariantError(
                "combined allocation exceeds a shared cap"
            )

        return RoutingPlan(
            budget=budget,
            explore_budget=explore_budget,
            exploit_budget=exploit_budget,
            allocation_epoch=epoch,
            observed_success_count=int(round(observed_total)),
            explore_by_key=explore,
            exploit_by_key=exploit,
            total_by_key=total,
            caps_by_key=caps,
            observed_evidence_mass=observed_total,
        )
