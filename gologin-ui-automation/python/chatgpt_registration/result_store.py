from __future__ import annotations

import json
import os
from pathlib import Path
from uuid import uuid4

from .models import RegistrationResult


class ResultStore:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path).resolve()

    def _read(self) -> dict[str, object]:
        if not self.path.exists():
            return {"version": 1, "runs": {}}
        try:
            parsed = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError(f"Result store is unreadable: {self.path}") from error
        if not isinstance(parsed, dict) or parsed.get("version") != 1:
            raise RuntimeError("Result store schema is invalid.")
        runs = parsed.get("runs")
        if not isinstance(runs, dict):
            raise RuntimeError("Result store runs map is invalid.")
        return parsed

    def save(self, result: RegistrationResult) -> dict[str, object]:
        state = self._read()
        runs = state["runs"]
        if not isinstance(runs, dict):
            raise RuntimeError("Result store runs map is invalid.")
        existing = runs.get(result.run_id)
        if (
            isinstance(existing, dict)
            and existing.get("status") == "success"
            and result.status == "success"
        ):
            return existing
        serialized = result.to_dict()
        forbidden = {"password", "otp", "api_key", "cookies", "session"}
        if forbidden.intersection(serialized):
            raise RuntimeError("Result contains a forbidden secret field.")
        runs[result.run_id] = serialized
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_name(f"{self.path.name}.{uuid4().hex}.tmp")
        temporary.write_text(
            json.dumps(state, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.replace(temporary, self.path)
        return serialized
