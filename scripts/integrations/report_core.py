"""Shared read limits and token accounting for local and Langfuse reports."""

from __future__ import annotations

import contextlib
import signal
import threading
import time
from typing import Any

MAX_REPORT_SECONDS = 120
MAX_RESPONSE = 4 * 1024 * 1024
MAX_TOTAL_RESPONSE_BYTES = 64 * 1024 * 1024
TOKEN_KEYS = ("input", "output", "total", "reasoning", "cache_read", "cache_write")
DEFAULT_REPORT_SCHEMA_VERSION = "1.0"


class BudgetExceeded(ValueError):
    """A report did not finish within its declared resource budgets."""


class ReportBudget:
    def __init__(
        self,
        *,
        max_seconds: float = MAX_REPORT_SECONDS,
        max_response_bytes: int = MAX_TOTAL_RESPONSE_BYTES,
        clock: Any = time.monotonic,
    ) -> None:
        self.clock = clock
        self.deadline = clock() + max_seconds
        self.max_response_bytes = max_response_bytes
        self.response_bytes = 0
        self._request_lock = threading.Lock()

    def check(self) -> None:
        if self.clock() >= self.deadline:
            raise BudgetExceeded(
                "Report wall-time budget exceeded; narrow the window and retry."
            )

    def request_timeout(self) -> float:
        self.check()
        return min(30.0, self.deadline - self.clock())

    def response_limit(self) -> int:
        remaining = self.max_response_bytes - self.response_bytes
        if remaining < 1:
            raise BudgetExceeded(
                "Report total response-byte budget exhausted; narrow the window and retry."
            )
        return min(MAX_RESPONSE, remaining)

    def record_response_bytes(self, count: int) -> None:
        if count < 0:
            raise BudgetExceeded("Langfuse response-byte accounting was invalid.")
        self.response_bytes += count
        if self.response_bytes > self.max_response_bytes:
            raise BudgetExceeded(
                "Report total response-byte budget exceeded; narrow the window and retry."
            )

    def admit_request(self) -> float:
        if not self._request_lock.acquire(blocking=False):
            raise BudgetExceeded(
                "Report concurrency budget exceeded; only one request may be active."
            )
        try:
            return self.request_timeout()
        except BaseException:
            self._request_lock.release()
            raise

    def release_request(self) -> None:
        self._request_lock.release()


@contextlib.contextmanager
def enforce_wall_time_budget(budget: ReportBudget):
    """Interrupt a slow local request at the report deadline when supported."""
    if threading.current_thread() is not threading.main_thread() or not hasattr(
        signal, "setitimer"
    ):
        yield
        return
    if signal.getitimer(signal.ITIMER_REAL) != (0.0, 0.0):
        raise ValueError(
            "Cannot safely enforce the report deadline while another process alarm is active."
        )
    previous_handler = signal.getsignal(signal.SIGALRM)

    def deadline_expired(_signum: int, _frame: Any) -> None:
        raise BudgetExceeded(
            "Report wall-time budget exceeded; narrow the window and retry."
        )

    signal.signal(signal.SIGALRM, deadline_expired)
    try:
        budget.check()
        signal.setitimer(signal.ITIMER_REAL, budget.deadline - budget.clock())
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous_handler)


def usage_summary(
    rows: list[dict[str, Any]],
    keys: tuple[str, ...] = TOKEN_KEYS,
    *,
    schema_version: str = DEFAULT_REPORT_SCHEMA_VERSION,
) -> dict[str, Any]:
    result = {}
    for key in keys:
        values = [
            value for row in rows if (value := row["usageDetails"].get(key)) is not None
        ]
        summary = {
            "sum": sum(values) if values else None,
            "reported": len(values),
        }
        if schema_version == "1.0":
            # Preserve the legacy meaning: invalid non-null values count as missing.
            summary["missing"] = len(rows) - len(values)
        elif schema_version == "2.0":
            excluded = sum(key in row.get("usageDetailsExcluded", ()) for row in rows)
            summary["missing"] = len(rows) - len(values) - excluded
            summary["excluded"] = excluded
        else:
            raise ValueError("Unsupported report schema version.")
        result[key] = summary
    return result
