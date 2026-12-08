import base64
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import gemcaptcha_test as api


class FakeResponse:
    def __init__(self, data):
        self.data = data

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self):
        return json.dumps(self.data).encode("utf-8")


class GemCaptchaTests(unittest.TestCase):
    def test_v2_payload_and_documented_solution_shapes(self):
        args = api.parser_for_cli().parse_args([
            "v2", "--website-url", "https://example.com/test",
            "--website-key", "public-site-key",
        ])
        self.assertEqual({
            "type": "RecaptchaV2TokenTask",
            "websiteURL": "https://example.com/test",
            "websiteKey": "public-site-key",
        }, api.build_task(args))
        self.assertEqual(
            {"gRecaptchaResponse": "token"},
            api.validate_solution("v2", {"gRecaptchaResponse": "token"}),
        )
        self.assertEqual(
            {"objects": [1, 5, 8], "type": "multi"},
            api.validate_solution("v2-image", {"objects": [1, 5, 8], "type": "multi"}),
        )
        self.assertEqual(
            {"index": 1}, api.validate_solution("funcaptcha-image", {"index": 1}),
        )

    def test_v3_creates_task_and_polls_until_ready(self):
        requests = []
        replies = iter([
            {"errorId": 0, "taskId": "task-123"},
            {"errorId": 0, "status": "processing"},
            {"errorId": 0, "status": "ready",
             "solution": {"gRecaptchaResponse": "test-token"}},
        ])

        def fake_urlopen(request, timeout):
            requests.append((request.full_url, json.loads(request.data), timeout))
            return FakeResponse(next(replies))

        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, {"GEMCAPTCHA_API_KEY": "test-secret"}), \
             patch.object(api, "urlopen", side_effect=fake_urlopen), \
             patch.object(api.time, "sleep") as sleep, \
             contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = api.main([
                "v3", "--website-url", "https://example.com/test",
                "--website-key", "public-site-key", "--min-score", "0.3",
                "--page-action", "verify",
            ])

        self.assertEqual(0, code)
        self.assertEqual(
            [f"{api.API_BASE}/createTask", f"{api.API_BASE}/getTaskResult",
             f"{api.API_BASE}/getTaskResult"],
            [request[0] for request in requests],
        )
        self.assertEqual({
            "clientKey": "test-secret",
            "task": {"type": "RecaptchaV3TokenTask",
                     "websiteURL": "https://example.com/test",
                     "websiteKey": "public-site-key", "minScore": 0.3,
                     "pageAction": "verify"},
        }, requests[0][1])
        self.assertEqual({"clientKey": "test-secret", "taskId": "task-123"},
                         requests[1][1])
        sleep.assert_called_once()
        self.assertEqual("test-token", json.loads(stdout.getvalue())["solution"]["gRecaptchaResponse"])
        self.assertNotIn("test-secret", stdout.getvalue() + stderr.getvalue())

    def test_image_task_payloads_use_raw_file_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            image = Path(directory) / "challenge.jpg"
            image.write_bytes(b"image bytes")
            parser = api.parser_for_cli()
            v2 = api.build_task(parser.parse_args([
                "v2-image", "--image", str(image), "--question", "traffic lights",
            ]))
            fun = api.build_task(parser.parse_args([
                "funcaptcha-image", "--image", str(image), "--other", "Pick the right image",
            ]))

        self.assertEqual("RecaptchaV2ImageTask", v2["type"])
        self.assertEqual("traffic lights", v2["question"])
        self.assertEqual("FuncaptchaImageTask", fun["type"])
        self.assertEqual("Pick the right image", fun["other"])
        self.assertEqual(base64.b64encode(b"image bytes").decode("ascii"),
                         v2["imageBase64"])
        self.assertEqual(v2["imageBase64"], fun["imageBase64"])

    def test_api_error_does_not_create_or_poll_again(self):
        with patch.object(api, "urlopen", return_value=FakeResponse({
            "errorId": 1, "errorCode": "ERROR_ZERO_BALANCE",
            "errorDescription": "Not enough credit for test-secret",
        })) as call:
            with self.assertRaisesRegex(api.GemCaptchaError, "ERROR_ZERO_BALANCE") as caught:
                api.post_json("createTask", {"clientKey": "test-secret"}, 5)
        call.assert_called_once()
        self.assertNotIn("test-secret", str(caught.exception))

    def test_balance_uses_documented_endpoint(self):
        with patch.object(api, "urlopen", return_value=FakeResponse({
            "errorId": 0, "balance": 1.25, "quantity": 10,
        })) as call:
            result = api.run(api.parser_for_cli().parse_args(["balance"]), "test-secret")
        self.assertEqual({"balance": 1.25, "quantity": 10}, result)
        self.assertEqual(f"{api.API_BASE}/getBalance", call.call_args.args[0].full_url)


if __name__ == "__main__":
    unittest.main()
