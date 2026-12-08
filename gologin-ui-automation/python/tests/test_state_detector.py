from __future__ import annotations

import unittest

from chatgpt_registration.models import RegistrationState
from chatgpt_registration.state_detector import DomSnapshot, classify_snapshot


class StateDetectorTests(unittest.TestCase):
    def test_live_proven_signup_signals_are_classified(self) -> None:
        landing = classify_snapshot(
            DomSnapshot(url="https://chatgpt.com/", body_text="", signup_button_count=1)
        )
        email = classify_snapshot(
            DomSnapshot(url="https://chatgpt.com/", body_text="", email_input_count=1)
        )
        password = classify_snapshot(
            DomSnapshot(
                url="https://auth.openai.com/create-account/password",
                body_text="Create a password",
                password_input_count=1,
            )
        )
        otp = classify_snapshot(
            DomSnapshot(
                url="https://auth.openai.com/email-verification",
                body_text="Check your inbox",
                otp_input_count=1,
            )
        )
        self.assertEqual(landing.state, RegistrationState.SIGNUP_PAGE)
        self.assertEqual(email.state, RegistrationState.SIGNUP_PAGE)
        self.assertEqual(password.state, RegistrationState.PASSWORD_PAGE)
        self.assertEqual(otp.state, RegistrationState.WAITING_OTP)

    def test_otp_error_wins_over_otp_page(self) -> None:
        invalid = classify_snapshot(
            DomSnapshot(
                url="https://auth.openai.com/email-verification",
                body_text="The verification code is invalid",
                error_text="The verification code is invalid",
                otp_input_count=1,
            )
        )
        expired = classify_snapshot(
            DomSnapshot(
                url="https://auth.openai.com/email-verification",
                body_text="This code has expired",
                error_text="This code has expired",
                otp_input_count=1,
            )
        )
        self.assertEqual(invalid.state, RegistrationState.OTP_INVALID)
        self.assertEqual(expired.state, RegistrationState.OTP_EXPIRED)

    def test_normal_signup_copy_is_not_misclassified_as_an_error(self) -> None:
        password = classify_snapshot(
            DomSnapshot(
                url="https://auth.openai.com/create-account/password",
                body_text="Already have an account? Log in. Password must be at least 8 characters.",
                password_input_count=1,
            )
        )
        account_exists = classify_snapshot(
            DomSnapshot(
                url="https://auth.openai.com/create-account/password",
                body_text="Account already exists",
                error_text="Account already exists",
                password_input_count=1,
            )
        )
        self.assertEqual(password.state, RegistrationState.PASSWORD_PAGE)
        self.assertEqual(account_exists.state, RegistrationState.ACCOUNT_EXISTS)

    def test_profile_and_authenticated_states_require_multiple_signals(self) -> None:
        profile = classify_snapshot(
            DomSnapshot(
                url="https://auth.openai.com/create-account",
                body_text="Tell us about you",
                profile_name_input_count=1,
                birthdate_input_count=1,
            )
        )
        authenticated = classify_snapshot(
            DomSnapshot(
                url="https://chatgpt.com/",
                body_text="New chat",
                logged_in_primary_count=1,
                logged_in_secondary_count=2,
                logged_out_negative_count=0,
            )
        )
        incomplete = classify_snapshot(
            DomSnapshot(
                url="https://chatgpt.com/",
                body_text="New chat",
                logged_in_primary_count=1,
            )
        )
        onboarding = classify_snapshot(
            DomSnapshot(
                url="https://chatgpt.com/",
                body_text="Welcome to ChatGPT",
                logged_in_primary_count=1,
                logged_in_secondary_count=2,
                logged_out_negative_count=0,
                blocking_dialog_count=1,
            )
        )
        self.assertEqual(profile.state, RegistrationState.PROFILE_PAGE)
        self.assertEqual(authenticated.state, RegistrationState.AUTHENTICATED)
        self.assertEqual(incomplete.state, RegistrationState.UNKNOWN_PAGE)
        self.assertEqual(onboarding.state, RegistrationState.UNKNOWN_PAGE)

    def test_security_challenge_is_a_human_checkpoint(self) -> None:
        result = classify_snapshot(
            DomSnapshot(
                url="https://auth.openai.com/",
                body_text="Verify you are human",
                email_input_count=1,
            )
        )
        self.assertEqual(result.state, RegistrationState.HUMAN_CHECKPOINT)
