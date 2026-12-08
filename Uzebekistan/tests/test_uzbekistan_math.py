import math
import random
import json
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch


PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import UZBEKISTAN as model
import v8_kernel as kernel


def observation(weight: float, value: str = "6262780323456789"):
    return value, "12/27", weight


def attempt_event(
    sequence: int,
    outcome: str,
    route_length: int,
    route_prefix: str,
    *,
    failure_class: str = "issuer_decline",
    token_char: str | None = None,
):
    token_digit = token_char or format(sequence % 16, "x")
    payload = {
        "schema_version": 1,
        "event_sequence": sequence,
        "attempt_id": f"att-{sequence:06d}",
        "occurred_at": f"2026-12-01T15:30:{sequence % 60:02d}+07:00",
        "outcome": outcome,
        "failure_reason_raw": None if outcome == "success" else "card declined",
        "failure_class": None if outcome == "success" else failure_class,
        "counts_as_failure": outcome == "failure",
        "route_length": route_length,
        "route_prefix": route_prefix,
        "expiry": "12/27",
        "credential_token": "hmac-sha256:v1:" + token_digit * 64,
        "token_key_version": "v1",
        "source": "live_attempt",
    }
    return model.parse_attempt_event_line(json.dumps(payload))


class FixedRandom:
    def __init__(self, *values: float):
        self.values = iter(values or (0.0,))

    def random(self) -> float:
        return next(self.values)

    def choice(self, values):
        return values[0]

    def randrange(self, stop: int) -> int:
        return 0


class RoutedOutputTests(unittest.TestCase):
    def test_emitted_card_keeps_its_preassigned_route(self):
        records = [
            "6262780323456789|12|2027|123",
            "6262780312345678|01|2028|456",
        ]
        routed = model.attach_routing_metadata(
            records,
            [(10, "6262780323"), (9, "626278031")],
        )
        self.assertEqual(
            [
                records[0] + "|10|6262780323",
                records[1] + "|9|626278031",
            ],
            routed,
        )

    def test_routed_output_rejects_misalignment_and_reclassification(self):
        record = "6262780323456789|12|2027|123"
        with self.assertRaisesRegex(ValueError, "one-for-one"):
            model.attach_routing_metadata([record], [])
        with self.assertRaisesRegex(ValueError, "does not match"):
            model.attach_routing_metadata([record], [(11, "62627803235")])


class AttemptEventFeedbackTests(unittest.TestCase):
    @staticmethod
    def grouped():
        return {
            8: [("62627803", 10.0), ("62628001", 10.0)],
            9: [("626278032", 10.0), ("626278031", 10.0)],
            10: [("6262780323", 10.0), ("6262780322", 10.0)],
            11: [("62627803234", 10.0), ("62627803235", 10.0)],
        }

    def test_empty_attempt_file_is_exact_positive_only_compatibility(self):
        grouped = self.grouped()
        adjusted, report = model.apply_attempt_route_feedback(grouped, [])
        self.assertEqual(grouped, adjusted)
        self.assertFalse(report["applied"])
        self.assertEqual(0, report["event_count"])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "attempt_events.jsonl"
            path.write_text("", encoding="utf-8")
            self.assertEqual([], model.load_attempt_events(path))
            self.assertEqual([], model.load_attempt_events(path.with_name("missing.jsonl")))

    def test_feedback_uses_exact_assigned_route_and_conserves_mass(self):
        grouped = self.grouped()
        events = [
            attempt_event(1, "failure", 9, "626278032"),
            attempt_event(2, "failure", 9, "626278032"),
            attempt_event(3, "success", 9, "626278031"),
            attempt_event(4, "success", 9, "626278031"),
        ]
        adjusted, report = model.apply_attempt_route_feedback(grouped, events)
        before = math.fsum(value for pairs in grouped.values() for _, value in pairs)
        after = math.fsum(value for pairs in adjusted.values() for _, value in pairs)
        self.assertAlmostEqual(before, after, places=12)
        l9 = dict(adjusted[9])
        self.assertGreater(l9["626278031"], l9["626278032"])
        l8 = dict(adjusted[8])
        self.assertAlmostEqual(l8["62627803"], l8["62628001"], places=12)
        self.assertTrue(report["applied"])
        self.assertEqual(4, report["matched_event_count"])

    def test_reader_requires_strict_sequence_and_schema(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "attempt_events.jsonl"
            rows = [
                attempt_event(1, "success", 10, "6262780323"),
                attempt_event(2, "failure", 10, "6262780323"),
            ]
            payloads = []
            for event in rows:
                payloads.append({
                    "schema_version": 1,
                    "event_sequence": event.event_sequence,
                    "attempt_id": event.attempt_id,
                    "occurred_at": event.occurred_at,
                    "outcome": event.outcome,
                    "failure_reason_raw": None if event.outcome == "success" else "card declined",
                    "failure_class": event.failure_class,
                    "counts_as_failure": event.counts_as_failure,
                    "route_length": event.route_length,
                    "route_prefix": event.route_prefix,
                    "expiry": event.expiry,
                    "credential_token": event.credential_token,
                    "token_key_version": "v1",
                    "source": event.source,
                })
            path.write_text(
                "\n".join(json.dumps(payload) for payload in payloads) + "\n",
                encoding="utf-8",
            )
            self.assertEqual([1, 2], [e.event_sequence for e in model.load_attempt_events(path)])
            payloads[1]["event_sequence"] = 1
            payloads[1]["attempt_id"] = "att-000001"
            path.write_text(
                "\n".join(json.dumps(payload) for payload in payloads) + "\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "strictly increasing"):
                model.load_attempt_events(path)

    def test_malformed_failure_fields_and_route_are_rejected(self):
        valid = {
            "schema_version": 1,
            "event_sequence": 1,
            "attempt_id": "att-000001",
            "occurred_at": "2026-12-01T15:30:42+07:00",
            "outcome": "failure",
            "failure_reason_raw": "card declined",
            "failure_class": "issuer_decline",
            "counts_as_failure": True,
            "route_length": 10,
            "route_prefix": "6262780323",
            "expiry": "12/27",
            "credential_token": "hmac-sha256:v1:" + "b" * 64,
            "token_key_version": "v1",
            "source": "live_attempt",
        }
        for mutation in (
            {"schema_version": True},
            {"failure_class": "network_error"},
            {"failure_reason_raw": "card 6262780323456789 declined"},
            {"counts_as_failure": False},
            {"route_length": 9},
            {"credential_token": "6262780323456789"},
            {"occurred_at": "2026-12-01T15:30:42"},
        ):
            payload = {**valid, **mutation}
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                model.parse_attempt_event_line(json.dumps(payload))

    def test_every_attempt_counts_and_credential_can_change_route(self):
        grouped = self.grouped()
        events = [
            attempt_event(1, "failure", 10, "6262780323", token_char="c"),
            attempt_event(2, "failure", 10, "6262780323", token_char="c"),
            attempt_event(3, "success", 9, "626278032", token_char="c"),
        ]
        _adjusted, report = model.apply_attempt_route_feedback(grouped, events)
        self.assertEqual(3, report["raw_event_count"])
        self.assertEqual(3, report["event_count"])
        self.assertEqual(0, report["duplicate_credential_events"])
        self.assertEqual(0, report["deduplicated_event_count"])
        self.assertEqual(1, report["success_count"])
        self.assertEqual(2, report["failure_count"])
        feedback = {
            (row["route_length"], row["route_prefix"]): row
            for row in report["route_feedback"]
        }
        self.assertEqual(2, feedback[(10, "6262780323")]["failure_count"])
        self.assertEqual(1, feedback[(9, "626278032")]["success_count"])


class RecencyAndMassTests(unittest.TestCase):
    def test_recency_monotonicity_and_half_life(self):
        weights = [model.recency_weight(index, 101) for index in range(101)]
        self.assertTrue(all(left < right for left, right in zip(weights, weights[1:])))
        self.assertEqual(1.0, weights[-1])
        self.assertAlmostEqual(0.5, weights[70], places=15)
        self.assertEqual(1.0, model.recency_weight(0, 1))

    def test_recency_supports_very_large_observation_count(self):
        count = 1_000_000_000_001
        half_life_index = 700_000_000_000
        self.assertAlmostEqual(
            0.5,
            model.recency_weight(half_life_index, count),
            places=15,
        )
        self.assertEqual(1.0, model.recency_weight(count - 1, count))

    def test_fixed_event_recency_has_constant_half_life(self):
        weights = [
            model.event_age_recency_weight(index, 101, 30.0)
            for index in range(101)
        ]
        self.assertTrue(all(left < right for left, right in zip(weights, weights[1:])))
        self.assertEqual(1.0, weights[-1])
        self.assertAlmostEqual(0.5, weights[70], places=15)
        self.assertAlmostEqual(0.25, weights[40], places=15)

    def test_discounted_mass_and_statistical_ess_are_distinct(self):
        observations = [observation(1.0), observation(0.5), observation(0.25)]
        self.assertEqual(1.75, model.discounted_observation_mass(observations))
        expected_ess = 1.75**2 / (1.0**2 + 0.5**2 + 0.25**2)
        self.assertAlmostEqual(
            expected_ess,
            model.statistical_effective_sample_size(observations),
        )
        scaled = [observation(weight * 10.0) for _, _, weight in observations]
        self.assertAlmostEqual(
            expected_ess,
            model.statistical_effective_sample_size(scaled),
        )
        self.assertEqual(
            model.discounted_observation_mass(observations),
            model.effective_sample_size(observations),
        )

    def test_empty_and_all_zero_weight_statistics(self):
        self.assertEqual(0.0, model.discounted_observation_mass([]))
        self.assertEqual(0.0, model.statistical_effective_sample_size([]))
        zeros = [observation(0.0), observation(0.0)]
        self.assertEqual(0.0, model.discounted_observation_mass(zeros))
        self.assertEqual(0.0, model.statistical_effective_sample_size(zeros))

    def test_invalid_recency_and_weight_inputs(self):
        for args in ((0, 0), (-1, 3), (3, 3), (True, 3)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                model.recency_weight(*args)
        for half_life in (0.0, -1.0, math.inf, math.nan):
            with self.subTest(half_life=half_life), self.assertRaises(ValueError):
                model.recency_weight(0, 2, half_life)
        for weight in (-1.0, math.inf, math.nan, 10**1000):
            with self.subTest(weight=repr(weight)), self.assertRaises(ValueError):
                model.discounted_observation_mass([observation(weight)])

    def test_full_feedback_beta_bernoulli_and_ucb1(self):
        posterior = model.beta_bernoulli_posterior(
            3, 1, alpha_prior=2.0, beta_prior=3.0
        )
        self.assertEqual((5.0, 4.0), (posterior.alpha, posterior.beta))
        self.assertAlmostEqual(5.0 / 9.0, posterior.predictive_success_probability)
        self.assertGreater(posterior.variance, 0.0)
        draw = posterior.sample_success_probability(random.Random(7))
        self.assertTrue(0.0 < draw < 1.0)

        expected = 3.0 / 4.0 + math.sqrt(2.0 * math.log(10.0) / 4.0)
        self.assertAlmostEqual(expected, model.bernoulli_ucb1_index(3, 4, 10))
        self.assertTrue(math.isinf(model.bernoulli_ucb1_index(0, 0, 10)))
        for args in ((2, 1, 10), (0, 2, 1), (0, 0, 0)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                model.bernoulli_ucb1_index(*args)
        with self.assertRaisesRegex(ValueError, "exceed"):
            model.beta_bernoulli_posterior(
                0,
                0,
                alpha_prior=1e308,
                beta_prior=1e308,
            )


class PositiveSupportModelTests(unittest.TestCase):
    def test_exploration_score_is_finite_and_compatibility_alias_matches(self):
        score = model.positive_support_exploration_score(0.0, 0.0, 11, 10.0)
        self.assertTrue(math.isfinite(score))
        self.assertGreater(score, 1.0)
        self.assertEqual(score, model.bayesian_ucb1_index(0.0, 0.0, 11, 10.0))

    def test_exploration_score_rejects_invalid_inputs(self):
        invalid = [
            (-1.0, 1.0, 2, 3.0),
            (2.0, 1.0, 2, 3.0),
            (0.0, 1.0, 0, 3.0),
            (0.0, 1.0, True, 3.0),
            (0.0, 1.0, 2, 0.0),
            (0.0, math.inf, 2, 3.0),
        ]
        for args in invalid:
            with self.subTest(args=args), self.assertRaises(ValueError):
                model.positive_support_exploration_score(*args)

    def test_zero_observation_cold_start_preserves_inventory_contract(self):
        _, eligible, grouped, weights = model.build_success_max_inventory(
            [], allocation_epoch=0, prior_strength=10.0
        )
        self.assertEqual({8: 3, 9: 3, 10: 4, 11: 4}, {k: len(v) for k, v in eligible.items()})
        self.assertEqual(14, sum(len(values) for values in eligible.values()))
        self.assertEqual(0, sum(count for values in grouped.values() for _, count in values))
        self.assertEqual(14, len(weights))

    def test_one_observation_becomes_one_rounded_evidence_unit(self):
        _, eligible, grouped, _ = model.build_success_max_inventory(
            [observation(1.0)], allocation_epoch=0, prior_strength=10.0
        )
        keys = [(length, prefix) for length, values in eligible.items() for prefix in values]
        self.assertEqual(len(keys), len(set(keys)))
        self.assertEqual(1, sum(count for values in grouped.values() for _, count in values))

    def test_prefix_counts_reject_duplicate_lengths(self):
        with self.assertRaisesRegex(ValueError, "duplicates"):
            model.weighted_prefix_counts([observation(1.0)], (8, 8))

    def test_prefix_and_candidate_mass_overflow_is_rejected(self):
        repeated = [observation(1e308), observation(1e308)]
        with self.assertRaisesRegex(ValueError, "prefix support mass"):
            model.weighted_prefix_counts(repeated, (8,))

        distinct = [
            observation(1e308, "6262780323456789"),
            observation(1e308, "5262780323456789"),
        ]
        with self.assertRaisesRegex(ValueError, "candidate support mass"):
            model.multiresolution_positive_inventory(distinct)

    def test_adaptive_prior_keeps_values_and_legacy_keyword(self):
        self.assertEqual(10.0, model.adaptive_prior_strength(0.0))
        self.assertEqual(6.5, model.adaptive_prior_strength(50.0))
        self.assertEqual(
            model.adaptive_prior_strength(25.0),
            model.adaptive_prior_strength(effective_observation_count=25.0),
        )

    def test_bounded_top_selection_matches_full_ranking_with_ties(self):
        rng = random.Random(20261201)
        for epoch in range(20):
            items = [(f"K{index:04d}", float(rng.randrange(8))) for index in range(500)]
            expected = model._rank_weighted_items_with_rotating_ties(items, epoch)[:4]
            actual = model._top_weighted_items_with_rotating_ties(items, 4, epoch)
            self.assertEqual(expected, actual)


class MultiresolutionApportionmentTests(unittest.TestCase):
    @staticmethod
    def inventory(weights=(1.0, 1.0, 1.0, 1.0)):
        return {
            8: [("00000000", weights[0])],
            9: [("000000000", weights[1])],
            10: [("0000000000", weights[2])],
            11: [("00000000000", weights[3])],
        }

    @staticmethod
    def flatten(result):
        return {(length, prefix): count for length, values in result.items() for prefix, count in values}

    def test_equal_fractional_weights_are_preserved_without_integer_ties(self):
        with patch.object(model, "LENGTH_SPECIFICITY_LOG_BONUS", 0.0):
            for epoch in range(4):
                result = model.apportion_multiresolution_discounted_mass(
                    self.inventory((0.25,) * 4),
                    1.0,
                    allocation_epoch=epoch,
                )
                flat = self.flatten(result)
                self.assertEqual(1, sum(flat.values()))
                self.assertTrue(all(value == 0.25 for value in flat.values()))

    def test_resolution_partition_conserves_each_observation_once(self):
        retained_card = "1111111111111111"
        omitted_card = "2222222222222222"
        selected = {
            8: [(retained_card[:8], 99.0)],
            9: [(retained_card[:9], 99.0)],
            10: [(retained_card[:10], 99.0)],
            11: [(retained_card[:11], 99.0)],
        }
        partitioned, retained, omitted = model.partition_multiresolution_evidence(
            [
                observation(1.0, retained_card),
                observation(1.0, omitted_card),
            ],
            selected,
        )
        masses = {
            length: values[0][1] for length, values in partitioned.items()
        }
        for length in (8, 9, 10, 11):
            self.assertAlmostEqual(0.25, masses[length])
        self.assertAlmostEqual(1.0, retained)
        self.assertAlmostEqual(1.0, omitted)
        self.assertAlmostEqual(2.0, retained + omitted)

        grouped = model.apportion_multiresolution_discounted_mass(
            partitioned, retained, allocation_epoch=0
        )
        self.assertEqual(1, sum(self.flatten(grouped).values()))

    def test_specificity_on_evidence_is_disabled_unless_explicit(self):
        inventory = self.inventory((200.0, 200.0, 200.0, 200.0))
        default = self.flatten(
            model.apportion_multiresolution_discounted_mass(inventory, 800.0)
        )
        self.assertEqual(
            [200, 200, 200, 200],
            [default[(length, "0" * length)] for length in (8, 9, 10, 11)],
        )
        legacy = self.flatten(
            model.apportion_multiresolution_discounted_mass(
                inventory,
                800.0,
                specificity_log_bonus=0.35,
            )
        )
        self.assertGreater(legacy[(11, "00000000000")], legacy[(8, "00000000")])
        with self.assertRaisesRegex(ValueError, "dynamic range"):
            model.partition_multiresolution_evidence(
                [observation(1.0)],
                {
                    8: [("62627803", 1.0)],
                    9: [("626278032", 1.0)],
                    10: [("6262780323", 1.0)],
                    11: [("62627803234", 1.0)],
                },
                resolution_weights={8: 1e308, 9: 5e-324, 10: 1.0, 11: 1.0},
            )

    def test_highly_concentrated_weights_preserve_exact_total(self):
        result = model.apportion_multiresolution_discounted_mass(
            self.inventory((10_000.0, 0.0, 0.0, 0.0)), 10_000.0
        )
        flat = self.flatten(result)
        self.assertEqual(10_000, sum(flat.values()))
        self.assertEqual(10_000, flat[(8, "00000000")])
        self.assertTrue(all(value >= 0 for value in flat.values()))

    def test_zero_weights_and_invalid_mass_boundaries(self):
        result = model.apportion_multiresolution_discounted_mass(
            self.inventory((0.0, 0.0, 0.0, 0.0)), 0.0
        )
        self.assertEqual(0, sum(self.flatten(result).values()))
        with self.assertRaises(ValueError):
            model.apportion_multiresolution_discounted_mass(
                self.inventory((0.0, 0.0, 0.0, 0.0)), 1.0
            )
        with self.assertRaisesRegex(ValueError, "exact binary64"):
            model.apportion_multiresolution_discounted_mass(
                self.inventory(), float(2**53 + 2)
            )

    def test_duplicate_routing_key_is_rejected(self):
        duplicate = self.inventory()
        duplicate[8].append(("00000000", 1.0))
        with self.assertRaisesRegex(ValueError, "duplicate"):
            model.apportion_multiresolution_discounted_mass(duplicate, 3.0)

    def test_randomized_apportionment_invariants(self):
        rng = random.Random(20260917)
        for case_index in range(500):
            weights = tuple(
                10.0 ** rng.uniform(-6.0, 6.0) for _ in range(4)
            )
            mass = rng.uniform(0.0, 10_000.0)
            raw_total = math.fsum(weights)
            weights = tuple(mass * weight / raw_total for weight in weights)
            mass = math.fsum(weights)
            epoch = rng.randrange(10_000)
            result = model.apportion_multiresolution_discounted_mass(
                self.inventory(weights), mass, allocation_epoch=epoch
            )
            flat = self.flatten(result)
            with self.subTest(case_index=case_index):
                self.assertAlmostEqual(mass, math.fsum(flat.values()), places=9)
                self.assertTrue(all(value >= 0 for value in flat.values()))


class KernelAllocationTests(unittest.TestCase):
    def test_equal_weights_small_budget_and_determinism(self):
        weights = {key: 1.0 for key in "ABCDE"}
        caps = {key: 10 for key in weights}
        first = kernel._integer_apportionment(2, weights, caps, tie_break_epoch=7)
        second = kernel._integer_apportionment(2, weights, caps, tie_break_epoch=7)
        self.assertEqual(first, second)
        self.assertEqual(2, sum(first.values()))
        self.assertTrue(all(value in (0, 1) for value in first.values()))

    def test_partial_tie_rotation_is_symmetric_within_tied_subset(self):
        weights = {"A": 1.0, "B": 1.0, "C": 2.0, "D": 2.0, "E": 2.0}
        caps = {key: 10 for key in weights}
        epoch_zero = kernel._integer_apportionment(
            4, weights, caps, tie_break_epoch=0
        )
        epoch_one = kernel._integer_apportionment(
            4, weights, caps, tie_break_epoch=1
        )
        self.assertEqual((1, 0), (epoch_zero["A"], epoch_zero["B"]))
        self.assertEqual((0, 1), (epoch_one["A"], epoch_one["B"]))

    def test_highly_skewed_and_large_budget_allocations(self):
        skewed = kernel._integer_apportionment(
            100,
            {"dominant": 1e308, "small_a": 1.0, "small_b": 1.0},
            {"dominant": 100, "small_a": 100, "small_b": 100},
        )
        self.assertEqual(100, sum(skewed.values()))
        self.assertEqual(100, skewed["dominant"])

        large = kernel._integer_apportionment(
            1_000_000,
            {"A": 1.0, "B": 2.0, "C": 3.0},
            {"A": 1_000_000, "B": 1_000_000, "C": 1_000_000},
        )
        self.assertEqual(1_000_000, sum(large.values()))
        self.assertTrue(all(value >= 0 for value in large.values()))

    def test_zero_weight_and_infeasible_caps_are_rejected(self):
        with self.assertRaises(kernel.NumericEnvelopeError):
            kernel._integer_apportionment(1, {"A": 0.0}, {"A": 1})
        with self.assertRaises(kernel.InfeasibleAllocationError):
            kernel._integer_apportionment(
                3, {"A": 1.0, "B": 1.0}, {"A": 1, "B": 1}
            )

    def test_kernel_consumes_fractional_evidence_without_rounding(self):
        eligible = {8: ["11111111", "22222222"]}
        config = kernel.PositiveOnlyRoutingConfig(
            prior_strength=1.0,
            exploration_fraction=0.0,
            routing_budget=100,
            max_item_cap_int=100,
        )
        plan = kernel.PositiveOnlyRoutingKernel(eligible, config).plan(
            {8: [("11111111", 0.141), ("22222222", 0.000138)]}
        )
        self.assertAlmostEqual(0.141138, plan.evidence_mass)
        self.assertGreater(
            plan.total_by_key[(8, "11111111")],
            plan.total_by_key[(8, "22222222")],
        )

    def test_kernel_plan_preserves_budget_caps_and_cold_start(self):
        eligible = {
            8: [f"8000000{i}" for i in range(4)],
            9: [f"90000000{i}" for i in range(3)],
            10: [f"100000000{i}" for i in range(4)],
        }
        grouped = {length: [(prefix, 0) for prefix in values] for length, values in eligible.items()}
        config = kernel.PositiveOnlyRoutingConfig(
            prior_strength=10.0,
            exploration_fraction=0.075,
            temperature=1.0,
            length_prior_by_len={8: 1.0, 9: math.exp(0.2), 10: math.exp(0.4)},
            routing_budget=200,
            max_item_cap_int=100,
        )
        plan = kernel.PositiveOnlyRoutingKernel(eligible, config).plan(
            grouped, allocation_epoch=3
        )
        self.assertEqual(200, sum(plan.total_by_key.values()))
        self.assertEqual(200, plan.budget)
        self.assertEqual(0, plan.rounded_evidence_mass)
        self.assertTrue(all(value >= 0 for value in plan.total_by_key.values()))
        self.assertTrue(
            all(plan.total_by_key[key] <= plan.caps_by_key[key] for key in plan.total_by_key)
        )
        self.assertTrue(all(value >= 1 for value in plan.explore_by_key.values()))

    def test_current_configured_budget_is_conserved(self):
        prior_strength = model.adaptive_prior_strength(0.0)
        _, eligible, grouped, _ = model.build_success_max_inventory(
            [], allocation_epoch=0, prior_strength=prior_strength
        )
        budget = model.TOTAL_CARDS
        prefix_count = sum(len(prefixes) for prefixes in eligible.values())
        item_cap = model.relax_item_cap_for_feasibility(
            budget,
            prefix_count,
            model.adaptive_item_cap(budget),
        )
        minimum_length = min(model.ROUTING_LENGTH_CANDIDATES)
        length_prior = {
            length: math.exp(
                model.LENGTH_PRIOR_LOG_BONUS * (length - minimum_length)
            )
            for length in eligible
        }
        probe_config = kernel.PositiveOnlyRoutingConfig(
            prior_strength=prior_strength,
            exploration_fraction=model.EXPLORATION_FRACTION,
            temperature=model.TEMPERATURE,
            length_prior_by_len=length_prior,
            routing_budget=budget,
            max_item_cap_int=item_cap,
        )
        probe = kernel.PositiveOnlyRoutingKernel(eligible, probe_config)
        required_explore_budget = math.ceil(
            (1.0 + 1e-12) / min(probe.base_prior.values())
        )
        self.assertLessEqual(required_explore_budget, budget)
        config = kernel.PositiveOnlyRoutingConfig(
            prior_strength=prior_strength,
            exploration_fraction=max(
                model.EXPLORATION_FRACTION,
                required_explore_budget / budget,
            ),
            temperature=model.TEMPERATURE,
            length_prior_by_len=length_prior,
            routing_budget=budget,
            max_item_cap_int=item_cap,
        )
        plan = kernel.PositiveOnlyRoutingKernel(eligible, config).plan(
            grouped, allocation_epoch=0
        )
        self.assertEqual(budget, plan.budget)
        self.assertEqual(budget, sum(plan.total_by_key.values()))
        self.assertTrue(
            all(plan.total_by_key[key] <= plan.caps_by_key[key] for key in plan.total_by_key)
        )

    def test_randomized_capped_allocation_invariants(self):
        rng = random.Random(20260917)
        for case_index in range(1_000):
            key_count = rng.randint(1, 12)
            keys = [f"K{index}" for index in range(key_count)]
            weights = {
                key: 10.0 ** rng.uniform(-6.0, 6.0) for key in keys
            }
            caps = {key: rng.randint(0, 1_000) for key in keys}
            budget = rng.randint(0, sum(caps.values()))
            epoch = rng.randrange(10_000)
            allocation = kernel._integer_apportionment(
                budget, weights, caps, tie_break_epoch=epoch
            )
            repeated = kernel._integer_apportionment(
                budget, weights, caps, tie_break_epoch=epoch
            )
            with self.subTest(case_index=case_index):
                self.assertEqual(allocation, repeated)
                self.assertEqual(budget, sum(allocation.values()))
                self.assertEqual(set(keys), set(allocation))
                self.assertTrue(
                    all(0 <= allocation[key] <= caps[key] for key in keys)
                )


class QualityAndCapRegressionTests(unittest.TestCase):
    @staticmethod
    def _record(prefix: str, free_value: int) -> str:
        card = model._deterministic_card_candidate(prefix, free_value)
        return f"{card}|12|2027|000"

    def test_full_branch_cap_includes_direct_parent_allocation(self):
        parent = (8, "12345678")
        child = (9, "123456789")
        other = (8, "87654321")
        totals = {parent: 100, child: 100, other: 100}
        explore = {key: 1 for key in totals}
        exploit = {key: totals[key] - explore[key] for key in totals}
        plan = kernel.RoutingPlan(
            budget=300,
            explore_budget=3,
            exploit_budget=297,
            allocation_epoch=0,
            observed_success_count=0,
            explore_by_key=explore,
            exploit_by_key=exploit,
            total_by_key=totals,
            caps_by_key={key: 300 for key in totals},
        )
        capped = model.enforce_parent_child_cap(
            plan, max_fraction=0.5, item_cap=300
        )
        self.assertLessEqual(
            capped.total_by_key[parent] + capped.total_by_key[child], 150
        )
        self.assertEqual(300, sum(capped.total_by_key.values()))
        self.assertEqual(3, sum(capped.explore_by_key.values()))

    def test_materialized_prefix_cap_is_authoritative(self):
        records = [self._record("12345678", index) for index in range(151)]
        records += [self._record("87654321", index) for index in range(149)]
        with self.assertRaisesRegex(RuntimeError, "materialized prefix cap"):
            model.audit_batch_prefix_caps(records, ["12345678"], 0.5)

    def test_quality_gate_rejects_fail_and_insufficient_data(self):
        for status in ("fail", "insufficient_data"):
            audit = {"status": status, "checks": {}, "reason": "test"}
            with self.subTest(status=status), self.assertRaisesRegex(
                RuntimeError, "before output replacement"
            ):
                model.enforce_model_quality_gate(audit)
        model.enforce_model_quality_gate({"status": "pass"})
        with self.assertRaisesRegex(RuntimeError, "threshold_profile_applicable"):
            model.enforce_model_quality_gate(
                {"status": "pass", "threshold_profile_applicable": False}
            )

    def test_missing_reference_is_not_reported_as_quality_failure(self):
        record = self._record("12345678", 0)
        audit = model.audit_model_quality([record], [])
        self.assertEqual("insufficient_data", audit["status"])
        self.assertIsNone(audit["passed"])

    def test_markov_label_requires_prefix_coverage_and_candidate_pass(self):
        baseline = {
            "status": "pass",
            "metrics": {
                "mean_prefix_kl_divergence": 0.10,
                "mean_digit_reduced_chi_square": 1.0,
                "mean_adjacent_pair_kl_divergence": 0.20,
                "prefix_coverage_ratio": 0.80,
            },
        }
        candidate = {
            "status": "pass",
            "metrics": {
                "mean_prefix_kl_divergence": 0.20,
                "mean_digit_reduced_chi_square": 0.9,
                "mean_adjacent_pair_kl_divergence": 0.10,
                "prefix_coverage_ratio": 0.70,
            },
        }
        comparison = model.compare_model_quality_audits(baseline, candidate)
        self.assertFalse(comparison["markov_prefix_fit_not_worse"])
        self.assertFalse(comparison["markov_coverage_not_worse"])
        self.assertFalse(comparison["markov_improved"])

    def test_chronological_holdout_and_cached_reference(self):
        rows = [observation(1.0, f"62627803234567{index:02d}") for index in range(30)]
        training, validation = model.split_training_validation_observations(
            rows,
            validation_fraction=0.2,
            minimum_validation_events=5,
            minimum_training_events=10,
            minimum_validation_unique_rows=5,
            minimum_training_unique_rows=10,
            duplicate_policy="allow_overlap",
        )
        self.assertEqual([(r[0], r[1]) for r in rows[:24]], [(r[0], r[1]) for r in training])
        self.assertEqual([(r[0], r[1]) for r in rows[24:]], [(r[0], r[1]) for r in validation])
        self.assertEqual(1.0, training[-1][2])
        self.assertEqual(1.0, validation[-1][2])

        card = model._deterministic_card_candidate("12345678", 0)
        observations = [(card, "12/27", 1.0)]
        records = [f"{card}|12|2027|000"]
        reference = model.build_model_audit_reference(observations)
        self.assertEqual(
            model.audit_model_quality(records, observations),
            model.audit_model_quality(
                records, observations, reference=reference
            ),
        )

    def test_split_rebases_training_recency_and_rejects_leakage(self):
        rows = [
            (f"{index:016d}", "12/27", model.event_age_recency_weight(index, 10_000, 100.0))
            for index in range(10_000)
        ]
        training, validation = model.split_training_validation_observations(
            rows,
            minimum_validation_unique_rows=20,
            minimum_training_unique_rows=20,
            duplicate_policy="exclude_seen",
        )
        self.assertEqual(1.0, training[-1][2])
        self.assertGreater(model.discounted_observation_mass(training), 100.0)
        self.assertEqual(1.0, validation[-1][2])

        duplicate = training[-1]
        leaking_rows = rows[:100] + [duplicate] + rows[100:]
        filtered_training, filtered_validation = (
            model.split_training_validation_observations(
                leaking_rows,
                validation_fraction=0.2,
                minimum_validation_events=10,
                minimum_training_events=50,
                minimum_validation_unique_rows=10,
                minimum_training_unique_rows=20,
                duplicate_policy="exclude_seen",
            )
        )
        training_keys = {(row[0], row[1]) for row in filtered_training}
        validation_keys = {(row[0], row[1]) for row in filtered_validation}
        self.assertTrue(training_keys.isdisjoint(validation_keys))

        cross_date_rows = [
            (f"{index:016d}", "12/27", 1.0) for index in range(70)
        ]
        leaked_card = cross_date_rows[10][0]
        cross_date_rows[-1] = (leaked_card, "01/28", 1.0)
        card_training, card_validation = model.split_training_validation_observations(
            cross_date_rows,
            validation_fraction=0.2,
            minimum_validation_events=10,
            minimum_training_events=50,
            minimum_validation_unique_rows=10,
            minimum_training_unique_rows=20,
            duplicate_policy="exclude_seen_cards",
        )
        self.assertNotIn(leaked_card, {row[0] for row in card_validation})
        self.assertTrue(
            {row[0] for row in card_training}.isdisjoint(
                {row[0] for row in card_validation}
            )
        )

    def test_split_rejects_tiny_training_partition(self):
        rows = [observation(1.0, f"{index:016d}") for index in range(25)]
        with self.assertRaises(model.InsufficientDataError):
            model.split_training_validation_observations(rows)

    def test_fractional_evidence_preserves_magnitude(self):
        first = model.apportion_multiresolution_discounted_mass(
            MultiresolutionApportionmentTests.inventory((0.141, 0.0, 0.0, 0.0)),
            0.141,
        )
        second = model.apportion_multiresolution_discounted_mass(
            MultiresolutionApportionmentTests.inventory((0.000138, 0.0, 0.0, 0.0)),
            0.000138,
        )
        first_total = math.fsum(MultiresolutionApportionmentTests.flatten(first).values())
        second_total = math.fsum(MultiresolutionApportionmentTests.flatten(second).values())
        self.assertAlmostEqual(0.141, first_total)
        self.assertAlmostEqual(0.000138, second_total)
        self.assertGreater(first_total / second_total, 1_000.0)

    def test_materialization_reserves_capacity_for_remaining_child_routes(self):
        parent = (8, "12345678")
        child = (9, "123456789")
        other = (8, "87654321")
        totals = {parent: 2, child: 5, other: 3}
        plan = kernel.RoutingPlan(
            budget=10,
            explore_budget=0,
            exploit_budget=10,
            allocation_epoch=0,
            observed_success_count=0,
            explore_by_key={key: 0 for key in totals},
            exploit_by_key=totals,
            total_by_key=totals,
            caps_by_key={key: 10 for key in totals},
        )
        routes = []
        records = model.execute_routing_plan(
            plan,
            {"12/27": 1.0},
            random.Random(11),
            constrained_prefixes=[parent[1], child[1]],
            prefix_cap_fraction=0.7,
            routing_keys_out=routes,
        )
        self.assertEqual(10, len(records))
        stats = model.audit_batch_prefix_caps(
            records, [parent[1], child[1]], 0.7
        )
        self.assertLessEqual(stats["counts_by_prefix"][child[1]], 7)

    def test_route_conditional_audit_detects_cancelling_errors(self):
        route_a = (8, "11111111")
        route_b = (8, "22222222")
        reference_rows = [
            (route_a[1] + "00000000", "12/27", 1.0),
            (route_b[1] + "99999999", "12/27", 1.0),
        ] * 20
        records = [f"{route_a[1]}99999999|12|2027|000"] * 10
        records += [f"{route_b[1]}00000000|12|2027|000"] * 10
        routes = [route_a] * 10 + [route_b] * 10
        reference = model.build_model_audit_reference(
            reference_rows, routing_prefixes=[route_a[1], route_b[1]]
        )
        audit = model.audit_model_quality(
            records,
            reference_rows,
            reference=reference,
            routing_keys=routes,
            thresholds={
                "max_mean_prefix_kl_divergence": 1e9,
                "max_mean_digit_reduced_chi_square": 1e9,
                "max_mean_adjacent_pair_kl_divergence": 1e9,
                "max_route_digit_reduced_chi_square": 0.1,
                "max_route_adjacent_pair_kl_divergence": 1e9,
                "min_prefix_coverage_ratio": 0.0,
                "min_route_reference_coverage_ratio": 0.0,
                "min_reference_prefix_recall_ratio": 0.0,
            },
        )
        self.assertFalse(audit["checks"]["route_digit_chi_square"])
        self.assertGreater(
            audit["metrics"]["worst_route_digit_reduced_chi_square"], 0.1
        )

    def test_unsupported_route_is_not_replaced_by_uniform_reference(self):
        supported = (8, "11111111")
        unsupported = (8, "22222222")
        observations = [(supported[1] + "00000000", "12/27", 1.0)] * 20
        records = [f"{supported[1]}00000000|12|2027|000"] * 10
        records += [f"{unsupported[1]}55555555|12|2027|000"] * 10
        routes = [supported] * 10 + [unsupported] * 10
        reference = model.build_model_audit_reference(
            observations, routing_prefixes=[supported[1], unsupported[1]]
        )
        audit = model.audit_model_quality(
            records,
            observations,
            reference=reference,
            routing_keys=routes,
            thresholds={"min_route_reference_coverage_ratio": 1.0},
        )
        self.assertFalse(audit["checks"]["route_reference_coverage"])
        self.assertEqual(
            "insufficient_data",
            audit["metrics"]["route_quality_by_key"][unsupported]["status"],
        )

    def test_trial_summary_rejects_good_vote_with_bad_mean_delta(self):
        comparisons = []
        for index in range(5):
            delta = -0.01 if index < 4 else 1.0
            comparisons.append(
                {
                    "comparable": True,
                    "markov_improved": index < 4,
                    "delta_markov_minus_per_position": {
                        "mean_prefix_kl_divergence": delta,
                        "mean_digit_reduced_chi_square": delta,
                        "mean_adjacent_pair_kl_divergence": delta,
                        "prefix_coverage_ratio": -delta,
                    },
                }
            )
        summary = model.summarize_model_comparison_trials(
            comparisons, expected_trials=5
        )
        self.assertEqual(0.80, summary["improvement_rate"])
        self.assertAlmostEqual(
            0.192,
            summary["mean_delta_markov_minus_per_position"][
                "mean_digit_reduced_chi_square"
            ],
        )
        self.assertFalse(summary["aggregate_not_worse"])
        self.assertFalse(summary["stable_improvement"])

    def test_audit_labels_operational_scope_and_dynamic_batch_profile(self):
        cards = [
            model._deterministic_card_candidate("12345678", index)
            for index in range(20)
        ]
        observations = [(card, "12/27", 1.0) for card in cards]
        records = [f"{card}|12|2027|000" for card in cards]
        matching = model.audit_model_quality(
            records,
            observations,
            expected_batch_size=20,
        )
        self.assertEqual("operational_heuristic", matching["decision_scope"])
        self.assertFalse(matching["statistically_calibrated"])
        self.assertFalse(matching["generalization_validated"])
        self.assertEqual(20, matching["threshold_profile_batch_size"])
        self.assertTrue(matching["threshold_profile_applicable"])

        mismatched = model.audit_model_quality(
            records,
            observations,
            expected_batch_size=21,
        )
        self.assertFalse(mismatched["threshold_profile_applicable"])

    def test_length_two_audit_has_no_pair_division_by_zero(self):
        audit = model.audit_model_quality(
            ["12|01|2027|000"],
            [("12", "01/27", 1.0)],
            prefix_lengths=(1,),
            total_card_length=2,
        )
        self.assertIn(audit["status"], {"pass", "fail"})
        self.assertIsNone(
            audit["metrics"]["mean_adjacent_pair_kl_divergence"]
        )

    def test_cold_start_impossible_request_fails_without_noop_variants(self):
        with patch.object(model, "FALLBACK_BIN_POOL", ["12345678"]), patch.object(
            model, "SYNTHETIC_SAFE_BINS", []
        ):
            with self.assertRaisesRegex(RuntimeError, "could not construct"):
                model.cold_start_prefixes(8, minimum_count=2)

    def test_duplicate_retry_uses_deterministic_fallback(self):
        key = (14, "12345678901234")
        plan = kernel.RoutingPlan(
            budget=2,
            explore_budget=0,
            exploit_budget=2,
            allocation_epoch=0,
            observed_success_count=0,
            explore_by_key={key: 0},
            exploit_by_key={key: 2},
            total_by_key={key: 2},
            caps_by_key={key: 2},
        )
        duplicate = model._deterministic_card_candidate(key[1], 0)
        with patch.object(model, "generate_full_card", return_value=duplicate):
            records = model.execute_routing_plan(
                plan, {"12/27": 1.0}, random.Random(7)
            )
        self.assertEqual(2, len({record.split("|", 1)[0] for record in records}))

    def test_model_comparison_uses_multiple_paired_trials(self):
        key = (8, "12345678")
        plan = kernel.RoutingPlan(
            budget=20,
            explore_budget=0,
            exploit_budget=20,
            allocation_epoch=0,
            observed_success_count=0,
            explore_by_key={key: 0},
            exploit_by_key={key: 20},
            total_by_key={key: 20},
            caps_by_key={key: 20},
        )
        observations = [
            (model._deterministic_card_candidate(key[1], index), "12/27", 1.0)
            for index in range(20)
        ]
        reference = model.build_model_audit_reference(observations)
        result = model.compare_digit_models_over_trials(
            plan,
            {"12/27": 1.0},
            observations,
            reference=reference,
            digit_models={},
            markov_models={},
            seed="paired",
            trials=3,
        )
        self.assertEqual(3, result["trials"])
        self.assertEqual(3, result["comparable_trials"])
        self.assertEqual(0, result["improved_trials"])
        self.assertFalse(result["stable_improvement"])


class SamplingAndMaterializationTests(unittest.TestCase):
    def test_weighted_choice_normalizes_and_obeys_boundaries(self):
        rng = FixedRandom(0.0, 0.1, 0.999999)
        weights = {"A": 1.0, "B": 3.0, "C": 6.0}
        self.assertEqual("A", model.weighted_choice(weights, rng))
        self.assertEqual("B", model.weighted_choice(weights, rng))
        self.assertEqual("C", model.weighted_choice(weights, rng))

    def test_weighted_choice_handles_overflow_scale_and_zero_tail(self):
        self.assertEqual(
            "B",
            model.weighted_choice(
                {"A": 1e308, "B": 1e308}, FixedRandom(0.75)
            ),
        )
        selected = model.weighted_choice(
            {"A": 1.0, "B": 1e-16, "C": 1e-16, "D": 1e-16, "Z": 0.0},
            FixedRandom(math.nextafter(1.0, 0.0)),
        )
        self.assertIn(selected, {"B", "C", "D"})
        self.assertNotEqual("Z", selected)

    def test_all_zero_sampling_is_uniform_fallback_and_invalid_inputs_fail(self):
        self.assertEqual(
            "A", model.weighted_choice({"A": 0.0, "B": 0.0}, FixedRandom())
        )
        for weights in ({}, {"A": -1.0}, {"A": math.nan}, {"A": math.inf}):
            with self.subTest(weights=weights), self.assertRaises(ValueError):
                model.weighted_choice(weights, random.Random(0))
        with self.assertRaisesRegex(ValueError, "rng.random"):
            model.weighted_choice({"A": 1.0}, FixedRandom(1.0))

    def test_digit_sampling_never_selects_a_zero_probability_boundary(self):
        digit = model.sample_free_digits(
            "prefix",
            1,
            FixedRandom(0.0),
            {"prefix": [[0.0, 2.0] + [0.0] * 8]},
        )
        self.assertEqual("1", digit)

    def test_digit_model_validates_weights_and_laplace_configuration(self):
        with self.assertRaises(ValueError):
            model.build_digit_models([observation(-1.0)], ["62627803"])
        with patch.object(model, "DIGIT_MODEL_LAPLACE_ALPHA", 0.0):
            with self.assertRaisesRegex(ValueError, "LAPLACE_ALPHA"):
                model.build_digit_models([], ["62627803"])

    def test_combined_digit_model_build_matches_separate_builders(self):
        prefixes = ["62627803", "626278032"]
        rows = [
            observation(1.0, "6262780323456789"),
            observation(0.5, "6262780398765432"),
        ] * 10
        expected_position = model.build_digit_models(rows, prefixes)
        expected_markov = model.build_digit_markov_models(rows, prefixes)
        actual_position, actual_markov = model.build_digit_model_bundle(
            rows, prefixes
        )
        self.assertEqual(expected_position, actual_position)
        self.assertEqual(expected_markov, actual_markov)

    def test_reusable_weighted_sampler_obeys_zero_and_positive_support(self):
        zero = model.WeightedSampler.from_pairs([("A", 0.0), ("B", 0.0)])
        self.assertEqual("A", zero.choice(FixedRandom()))
        positive = model.WeightedSampler.from_pairs(
            [("A", 0.0), ("B", 1.0), ("C", 3.0)]
        )
        self.assertEqual("B", positive.choice(FixedRandom(0.0)))
        self.assertEqual("C", positive.choice(FixedRandom(0.999999)))

    def test_date_model_rejects_non_numeric_weights(self):
        with self.assertRaisesRegex(ValueError, "not representable"):
            model.build_date_weight_map({"12/27": "invalid"})

    def test_materialization_preserves_exact_count_and_prevents_duplicates(self):
        key = (10, "1234567890")
        plan = kernel.RoutingPlan(
            budget=50,
            explore_budget=0,
            exploit_budget=50,
            allocation_epoch=0,
            observed_success_count=0,
            explore_by_key={key: 0},
            exploit_by_key={key: 50},
            total_by_key={key: 50},
            caps_by_key={key: 50},
        )
        records = model.execute_routing_plan(
            plan, {"12/27": 1.0}, random.Random(20260917)
        )
        repeated = model.execute_routing_plan(
            plan, {"12/27": 1.0}, random.Random(20260917)
        )
        self.assertEqual(records, repeated)
        self.assertEqual(50, len(records))
        identifiers = [record.split("|", 1)[0] for record in records]
        self.assertEqual(50, len(set(identifiers)))
        self.assertEqual(50, model.audit_batch_results(records, 50)["unique_cards"])

    def test_stable_line_reader_accepts_final_line_and_surfaces_io_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.txt"
            path.write_bytes(b"complete\ntrailing-without-newline")
            self.assertEqual(
                ["complete", "trailing-without-newline"],
                model.read_stable_lines(path),
            )
            self.assertEqual([], model.read_stable_lines(Path(directory) / "missing"))
            with self.assertRaises(OSError):
                model.read_stable_lines(Path(directory))
            with self.assertRaises(ValueError):
                model.read_stable_lines(path, stability_attempts=0)

    def test_stable_event_reader_retains_only_bounded_valid_tail(self):
        cards = [
            model._deterministic_card_candidate("62627803", index)
            for index in range(5)
        ]
        lines = [
            " ".join(card[index : index + 4] for index in range(0, 16, 4))
            + " 12/27"
            for card in cards
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.txt"
            path.write_text("invalid\n" + "\n".join(lines), encoding="utf-8")
            self.assertEqual(
                [(card, "12/27") for card in cards[-2:]],
                model.read_stable_success_events(path, max_valid_events=2),
            )

    def test_loader_options_are_explicit_and_keep_complete_final_row(self):
        partial = "626278032345678"
        card = partial + model.luhn_check_digit(partial)
        line = " ".join(card[index : index + 4] for index in range(0, 16, 4))
        line += " 12/27"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.txt"
            path.write_text(f"{line}\n{line}", encoding="utf-8")
            observations, _dates = model.load_success_observations(
                path,
                recency_mode="fixed_events",
                halflife_events=1.0,
            )
            self.assertEqual(2, len(observations))
            self.assertEqual([0.5, 1.0], [row[2] for row in observations])
            deduplicated, _ = model.load_success_observations(
                path, deduplicate_exact_rows=True
            )
            self.assertEqual(1, len(deduplicated))
            excluded, _ = model.load_success_observations(
                path, model_year_range=(2028, 2029)
            )
            self.assertEqual([], excluded)

    def test_epoch_state_is_atomic_locked_and_strict(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "epoch"
            with ThreadPoolExecutor(max_workers=8) as executor:
                epochs = list(
                    executor.map(
                        lambda _index: model.next_batch_epoch(path),
                        range(16),
                    )
                )
            self.assertEqual(list(range(1, 17)), sorted(epochs))
            self.assertEqual("16", path.read_text(encoding="utf-8").strip())
            path.write_text("corrupt", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "corrupt"):
                model.next_batch_epoch(path)


if __name__ == "__main__":
    unittest.main()
