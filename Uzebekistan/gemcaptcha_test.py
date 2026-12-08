"""Test GemCaptcha's documented reCAPTCHA and FunCaptcha APIs.

Set GEMCAPTCHA_API_KEY in the environment, then run ``python gemcaptcha_test.py -h``.
The API may charge for each task created by this script.
This does not support hCaptcha challenges such as Stripe's hCaptcha iframe.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen


API_BASE = "https://api.gemcaptcha.com/v2"


class GemCaptchaError(Exception):
    """A network, API, or response-format error."""


def positive_float(value: str) -> float:
    try:
        number = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("must be a positive number") from exc
    if not (0 < number < float("inf")):
        raise argparse.ArgumentTypeError("must be a positive finite number")
    return number


def website_url(value: str) -> str:
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise argparse.ArgumentTypeError("must be a full http(s) URL")
    return value


def parser_for_cli() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Test documented GemCaptcha tasks; no hCaptcha support (solving may consume credit)")
    parser.add_argument("--request-timeout", type=positive_float, default=20.0,
                        help="HTTP timeout in seconds (default: 20)")
    parser.add_argument("--poll-interval", type=positive_float, default=2.0,
                        help="seconds between pending-result checks (default: 2)")
    parser.add_argument("--max-wait", type=positive_float, default=120.0,
                        help="maximum seconds to wait for a result (default: 120)")
    commands = parser.add_subparsers(dest="command", required=True)

    commands.add_parser("balance", help="check API key and remaining balance")

    for name in ("v2", "v3"):
        task = commands.add_parser(name, help=f"test reCAPTCHA {name} token solving")
        task.add_argument("--website-url", required=True, type=website_url)
        task.add_argument("--website-key", required=True)
        if name == "v3":
            task.add_argument("--min-score", type=float, choices=(0.3, 0.7, 0.9),
                              required=True)
            task.add_argument("--page-action", required=True)

    image = commands.add_parser("v2-image", help="test reCAPTCHA v2 image solving")
    image.add_argument("--image", required=True, type=Path,
                       help="captcha image file; use a documented standard size")
    image.add_argument("--question", required=True,
                       help="image challenge, for example: traffic lights")

    funcaptcha = commands.add_parser("funcaptcha-image", help="test FunCaptcha image solving")
    funcaptcha.add_argument("--image", required=True, type=Path,
                           help="challenge image file, not a screenshot")
    funcaptcha.add_argument("--other", required=True,
                           help="full challenge question shown by FunCaptcha")
    return parser


def image_base64(path: Path) -> str:
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise GemCaptchaError(f"Cannot read image {path}: {exc.strerror or exc}") from exc
    if not data:
        raise GemCaptchaError(f"Image is empty: {path}")
    return base64.b64encode(data).decode("ascii")


def build_task(args: argparse.Namespace) -> dict:
    if args.command == "v2":
        return {"type": "RecaptchaV2TokenTask", "websiteURL": args.website_url,
                "websiteKey": args.website_key}
    if args.command == "v3":
        return {"type": "RecaptchaV3TokenTask", "websiteURL": args.website_url,
                "websiteKey": args.website_key, "minScore": args.min_score,
                "pageAction": args.page_action}
    if args.command == "v2-image":
        return {"type": "RecaptchaV2ImageTask", "imageBase64": image_base64(args.image),
                "question": args.question}
    if args.command == "funcaptcha-image":
        return {"type": "FuncaptchaImageTask", "imageBase64": image_base64(args.image),
                "other": args.other}
    raise GemCaptchaError(f"Unsupported command: {args.command}")


def api_error(data: dict, client_key: str) -> GemCaptchaError:
    code = data.get("errorCode") or "unknown code"
    description = data.get("errorDescription") or "no description"
    message = f"GemCaptcha error {data.get('errorId')}: {code} — {description}"
    if client_key:
        message = message.replace(client_key, "[REDACTED]")
    return GemCaptchaError(message)


def post_json(endpoint: str, payload: dict, timeout: float) -> dict:
    request = Request(
        f"{API_BASE}/{endpoint}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urlopen(request, timeout=timeout) as response:
            body = response.read()
    except HTTPError as exc:
        # An API error body may contain caller data. Only show documented error fields.
        try:
            data = json.loads(exc.read())
        except (ValueError, OSError):
            raise GemCaptchaError(f"HTTP {exc.code} from {endpoint}") from exc
        if isinstance(data, dict) and data.get("errorId"):
            raise api_error(data, payload.get("clientKey", "")) from exc
        raise GemCaptchaError(f"HTTP {exc.code} from {endpoint}") from exc
    except (URLError, TimeoutError) as exc:
        detail = str(exc.reason if isinstance(exc, URLError) else exc)
        client_key = payload.get("clientKey", "")
        if client_key:
            detail = detail.replace(client_key, "[REDACTED]")
        raise GemCaptchaError(f"Network error calling {endpoint}: {detail}") from exc

    try:
        data = json.loads(body)
    except ValueError as exc:
        raise GemCaptchaError(f"Non-JSON response from {endpoint}") from exc
    if not isinstance(data, dict) or type(data.get("errorId")) is not int:
        raise GemCaptchaError(f"Unexpected response format from {endpoint}")
    if data["errorId"] != 0:
        raise api_error(data, payload.get("clientKey", ""))
    return data


def validate_solution(command: str, solution: object) -> dict:
    if not isinstance(solution, dict):
        raise GemCaptchaError("Ready result has no solution object")
    if command in ("v2", "v3"):
        if not isinstance(solution.get("gRecaptchaResponse"), str) or not solution["gRecaptchaResponse"]:
            raise GemCaptchaError("Ready result is missing gRecaptchaResponse")
    elif command == "v2-image":
        objects = solution.get("objects")
        if not isinstance(objects, list) or not all(type(item) is int for item in objects):
            raise GemCaptchaError("Ready result is missing the objects array")
        if not isinstance(solution.get("type"), str):
            raise GemCaptchaError("Ready result is missing the image solution type")
    elif command == "funcaptcha-image":
        if type(solution.get("index")) is not int or solution["index"] < 1:
            raise GemCaptchaError("Ready result is missing a valid 1-based index")
    return solution


def run(args: argparse.Namespace, client_key: str) -> dict:
    if args.command == "balance":
        result = post_json("getBalance", {"clientKey": client_key}, args.request_timeout)
        if "balance" not in result or "quantity" not in result:
            raise GemCaptchaError("getBalance succeeded but returned incomplete balance data")
        return {key: result.get(key) for key in ("balance", "quantity")}

    task = build_task(args)
    created = post_json("createTask", {"clientKey": client_key, "task": task},
                        args.request_timeout)
    task_id = created.get("taskId")
    if not isinstance(task_id, str) or not task_id:
        raise GemCaptchaError("createTask succeeded but returned no taskId")
    print(f"Created taskId: {task_id}", file=sys.stderr)

    deadline = time.monotonic() + args.max_wait
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise GemCaptchaError(f"Timed out waiting for taskId {task_id}")
        result = post_json("getTaskResult", {"clientKey": client_key, "taskId": task_id},
                           min(args.request_timeout, remaining))
        status = result.get("status")
        if status == "ready":
            solution = validate_solution(args.command, result.get("solution"))
            return {"taskId": task_id, "status": status, "solution": solution}
        if status != "processing":
            raise GemCaptchaError(f"Unexpected status for taskId {task_id}: {status!r}")
        time.sleep(min(args.poll_interval, max(0.0, deadline - time.monotonic())))


def main(argv: list[str] | None = None) -> int:
    args = parser_for_cli().parse_args(argv)
    client_key = os.environ.get("GEMCAPTCHA_API_KEY", "").strip()
    if not client_key:
        print("Set GEMCAPTCHA_API_KEY before running this command.", file=sys.stderr)
        return 2
    try:
        result = run(args, client_key)
    except GemCaptchaError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
