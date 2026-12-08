from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from chatgpt_registration.models import RegistrationResult, RegistrationState
from chatgpt_registration.result_store import ResultStore


class ResultStoreTests(unittest.TestCase):
    def result(self) -> RegistrationResult:
        now = datetime.now(timezone.utc).isoformat()
        return RegistrationResult(
            run_id="run-1",
            profile_name="registration-profile-1",
            status="success",
            state=RegistrationState.SUCCESS,
            started_at=now,
            finished_at=now,
            email="a@example.com",
            provider_order_id="order-1",
            retry_count=0,
        )

    def test_success_is_idempotent_by_run_id_and_contains_no_auth_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "results.json"
            store = ResultStore(path)
            first = store.save(self.result())
            second = store.save(self.result())
            parsed = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(first, second)
            self.assertEqual(list(parsed["runs"]), ["run-1"])
            serialized = json.dumps(parsed).casefold()
            for forbidden in ("password", '"otp"', "api_key", "cookie", '"session"'):
                self.assertNotIn(forbidden, serialized)
