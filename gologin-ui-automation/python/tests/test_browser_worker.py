from __future__ import annotations

import unittest

from chatgpt_registration.browser_worker import sanitize_diagnostic_value


class BrowserWorkerDiagnosticTests(unittest.TestCase):
    def test_diagnostic_email_redaction_is_recursive(self) -> None:
        raw = {
            "title": "Verify person@example.com",
            "headings": ["Code sent to another.person+tag@example.co.uk"],
            "controls": [
                {
                    "ariaLabel": "Email for person@example.com",
                    "placeholder": "person@example.com",
                    "name": "login_hint",
                }
            ],
        }

        sanitized = sanitize_diagnostic_value(raw)

        self.assertEqual(sanitized["title"], "Verify p***@example.com")
        self.assertEqual(
            sanitized["headings"],
            ["Code sent to a***@example.co.uk"],
        )
        self.assertEqual(
            sanitized["controls"][0]["ariaLabel"],
            "Email for p***@example.com",
        )
        self.assertEqual(
            sanitized["controls"][0]["placeholder"],
            "p***@example.com",
        )
        self.assertEqual(sanitized["controls"][0]["name"], "login_hint")


if __name__ == "__main__":
    unittest.main()
