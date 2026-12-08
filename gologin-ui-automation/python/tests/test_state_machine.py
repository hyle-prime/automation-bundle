from __future__ import annotations

import unittest

from chatgpt_registration.models import (
    RegistrationConfig,
    RegistrationState,
    StateMachine,
    StateTransitionError,
)


class StateMachineTests(unittest.TestCase):
    def test_password_signup_happy_path_is_allowed(self) -> None:
        machine = StateMachine()
        states = [
            RegistrationState.BROWSER_READY,
            RegistrationState.SIGNUP_PAGE,
            RegistrationState.EMAIL_SUBMITTED,
            RegistrationState.WAITING_OTP,
            RegistrationState.PASSWORD_PAGE,
            RegistrationState.PASSWORD_SUBMITTED,
            RegistrationState.WAITING_OTP,
            RegistrationState.OTP_RECEIVED,
            RegistrationState.OTP_SUBMITTED,
            RegistrationState.PROFILE_PAGE,
            RegistrationState.PROFILE_SUBMITTED,
            RegistrationState.WAITING_AUTH,
            RegistrationState.AUTHENTICATED,
            RegistrationState.SUCCESS,
        ]
        for state in states:
            machine.transition(state, "test")
        self.assertEqual(machine.current_state, RegistrationState.SUCCESS)
        self.assertEqual([entry.state for entry in machine.history], [RegistrationState.START, *states])

    def test_blind_transition_is_rejected(self) -> None:
        machine = StateMachine()
        with self.assertRaises(StateTransitionError):
            machine.transition(RegistrationState.OTP_SUBMITTED, "invalid_skip")

    def test_otp_invalid_can_transition_to_a_new_wait(self) -> None:
        machine = StateMachine()
        for state in (
            RegistrationState.BROWSER_READY,
            RegistrationState.SIGNUP_PAGE,
            RegistrationState.EMAIL_SUBMITTED,
            RegistrationState.PASSWORD_PAGE,
            RegistrationState.PASSWORD_SUBMITTED,
            RegistrationState.WAITING_OTP,
            RegistrationState.OTP_RECEIVED,
            RegistrationState.OTP_SUBMITTED,
            RegistrationState.OTP_INVALID,
            RegistrationState.WAITING_OTP,
        ):
            machine.transition(state, "test")
        self.assertEqual(machine.current_state, RegistrationState.WAITING_OTP)

    def test_headless_registration_is_rejected_for_gologin(self) -> None:
        with self.assertRaisesRegex(ValueError, "headless=false"):
            RegistrationConfig.from_dict(
                {
                    "runId": "run-1",
                    "cdpEndpoint": "http://127.0.0.1:45123",
                    "profileName": "profile-1",
                    "password": "example-password",
                    "fullName": "Example User",
                    "birthdate": "1990-01-02",
                    "serviceCode": "verified-service",
                    "headless": True,
                }
            )
