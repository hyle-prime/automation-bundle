from __future__ import annotations

import asyncio
import random
import time
from collections.abc import Awaitable, Callable
from typing import TypeVar


T = TypeVar("T")


async def retry_async(
    operation: Callable[[], Awaitable[T]],
    *,
    attempts: int,
    should_retry: Callable[[Exception], bool],
    retry_after_seconds: Callable[[Exception], float | None] | None = None,
    base_delay_seconds: float = 0.5,
    max_delay_seconds: float = 10.0,
    max_elapsed_seconds: float | None = None,
    random_source: Callable[[], float] = random.random,
) -> T:
    if attempts < 1:
        raise ValueError("attempts must be at least 1.")
    started = time.monotonic()
    last_error: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            return await operation()
        except asyncio.CancelledError:
            raise
        except Exception as error:
            last_error = error
            if attempt >= attempts or not should_retry(error):
                raise
            exponential = min(
                max_delay_seconds,
                max(0.0, base_delay_seconds) * (2 ** (attempt - 1)),
            )
            jitter = exponential * (0.8 + 0.4 * random_source())
            server_delay = retry_after_seconds(error) if retry_after_seconds else None
            delay = max(jitter, max(0.0, server_delay or 0.0))
            if max_elapsed_seconds is not None:
                elapsed = time.monotonic() - started
                if elapsed + delay > max_elapsed_seconds:
                    raise
            await asyncio.sleep(delay)
    if last_error is None:
        raise RuntimeError("Retry operation exited without a result or error.")
    raise last_error
