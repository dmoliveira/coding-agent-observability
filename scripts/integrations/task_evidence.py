"""Read explicitly selected, structural task attestations; never discover or write data."""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import re
import stat
from collections import defaultdict
from pathlib import Path
from typing import Any

MAX_BYTES = 1024 * 1024
MAX_TASKS = 1000
MAX_BINDINGS = 16
ID = re.compile(r"[A-Za-z0-9_-]{1,160}\Z")
TIMESTAMP = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})\Z"
)
KINDS = ("epic", "task", "subtask")
STATUSES = (
    "not_started",
    "in_progress",
    "completed",
    "blocked",
    "failed",
    "interrupted",
    "canceled",
    "unknown",
)
VALIDATIONS = ("passed", "failed", "not_run", "unknown")
PROVENANCE = ("human", "agent", "automation", "unknown")
SUBMISSION_DISPOSITIONS = ("submitted", "rejected", "accepted", "unknown")
CHECK_RESULTS = ("passed", "failed", "canceled", "unknown")
BLOCKER_CATEGORIES = (
    "dependency",
    "authorization",
    "environment",
    "external_service",
    "policy",
    "unknown",
)
TASK_FIELDS = {
    "id",
    "kind",
    "parent_id",
    "status",
    "validation",
    "attested_by",
    "bindings",
}
SUBMISSION_FIELDS = {
    "id",
    "task_id",
    "artifact_revision",
    "prior_submission_id",
    "disposition",
    "attested_by",
}
CHECK_FIELDS = {
    "id",
    "submission_id",
    "artifact_revision",
    "applicable",
    "result",
    "attested_by",
}
BLOCKER_FIELDS = {
    "id",
    "task_id",
    "category",
    "blocked_at",
    "unblocked_at",
    "attested_by",
}


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Task evidence contains duplicate JSON keys.")
        result[key] = value
    return result


def _identifier(value: Any) -> bool:
    return isinstance(value, str) and ID.fullmatch(value) is not None


def _timestamp(value: Any, *, label: str) -> str:
    try:
        parsed = (
            dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
            if isinstance(value, str) and TIMESTAMP.fullmatch(value)
            else None
        )
        if parsed is None or parsed.tzinfo is None or parsed.utcoffset() is None:
            raise ValueError
        return parsed.astimezone(dt.timezone.utc).isoformat()
    except (ValueError, OverflowError):
        raise ValueError(
            f"Task evidence {label} must be an ISO timestamp with timezone."
        ) from None


def validate(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or value.get("schema_version") not in ("1.0", "2.0"):
        raise ValueError("Task evidence has an invalid schema or version.")
    schema_version = value["schema_version"]
    expected = (
        {"schema_version", "as_of", "tasks"}
        if schema_version == "1.0"
        else {"schema_version", "as_of", "tasks", "submissions", "checks", "blockers"}
    )
    if set(value) != expected:
        raise ValueError("Task evidence has an invalid schema or version.")
    normalized_stamp = _timestamp(value["as_of"], label="as_of")
    tasks = value["tasks"]
    if not isinstance(tasks, list) or len(tasks) > MAX_TASKS:
        raise ValueError("Task evidence must contain at most 1000 tasks.")
    ids: set[str] = set()
    parents: dict[str, str | None] = {}
    for task in tasks:
        if not isinstance(task, dict) or set(task) != TASK_FIELDS:
            raise ValueError("Task evidence contains an invalid task record.")
        task_id = task["id"]
        if not _identifier(task_id) or task_id in ids:
            raise ValueError("Task evidence contains an invalid or duplicate task ID.")
        ids.add(task_id)
        parent = task["parent_id"]
        if parent is not None and not _identifier(parent):
            raise ValueError("Task evidence contains an invalid parent ID.")
        parents[task_id] = parent
        if any(
            not isinstance(task[key], str) or task[key] not in choices
            for key, choices in (
                ("kind", KINDS),
                ("status", STATUSES),
                ("validation", VALIDATIONS),
                ("attested_by", PROVENANCE),
            )
        ):
            raise ValueError("Task evidence contains an unrecognized category.")
        bindings = task["bindings"]
        if not isinstance(bindings, list) or len(bindings) > MAX_BINDINGS:
            raise ValueError("Each task may bind at most 16 turns.")
        seen: set[tuple[str, str]] = set()
        for binding in bindings:
            if (
                not isinstance(binding, dict)
                or set(binding) != {"trace_id", "turn_id"}
                or not _identifier(binding["trace_id"])
                or not _identifier(binding["turn_id"])
            ):
                raise ValueError("Task evidence contains an invalid turn binding.")
            key = (binding["trace_id"], binding["turn_id"])
            if key in seen:
                raise ValueError("Task evidence contains a duplicate turn binding.")
            seen.add(key)
    # Parent links may point outside a partial snapshot, but cycles are invalid.
    checked: set[str] = set()
    for task_id in parents:
        path: set[str] = set()
        current: str | None = task_id
        while current in parents and current not in checked:
            if current in path:
                raise ValueError("Task evidence contains a cyclic hierarchy.")
            path.add(current)
            current = parents[current]
        checked.update(path)
    if schema_version == "1.0":
        return {**value, "as_of": normalized_stamp}

    submissions = value["submissions"]
    checks = value["checks"]
    blockers = value["blockers"]
    if not all(
        isinstance(records, list) and len(records) <= MAX_TASKS
        for records in (submissions, checks, blockers)
    ):
        raise ValueError(
            "Task lifecycle evidence must contain at most 1000 records per type."
        )
    submission_ids: set[str] = set()
    submissions_by_id: dict[str, dict[str, Any]] = {}
    for submission in submissions:
        if not isinstance(submission, dict) or set(submission) != SUBMISSION_FIELDS:
            raise ValueError("Task evidence contains an invalid submission record.")
        if (
            not _identifier(submission["id"])
            or submission["id"] in submission_ids
            or submission["task_id"] not in ids
            or not _identifier(submission["artifact_revision"])
            or submission["prior_submission_id"] is not None
            and not _identifier(submission["prior_submission_id"])
            or submission["disposition"] not in SUBMISSION_DISPOSITIONS
            or submission["attested_by"] not in PROVENANCE
        ):
            raise ValueError("Task evidence contains an invalid submission record.")
        submission_ids.add(submission["id"])
        submissions_by_id[submission["id"]] = submission
    for submission in submissions:
        prior = submission["prior_submission_id"]
        if prior is not None and (
            prior not in submissions_by_id
            or submissions_by_id[prior]["task_id"] != submission["task_id"]
        ):
            raise ValueError("Task evidence has an invalid submission predecessor.")
    for submission_id in submission_ids:
        seen: set[str] = set()
        current: str | None = submission_id
        while current is not None:
            if current in seen:
                raise ValueError("Task evidence has cyclic submission predecessors.")
            seen.add(current)
            current = submissions_by_id[current]["prior_submission_id"]

    check_ids: set[str] = set()
    for check in checks:
        if not isinstance(check, dict) or set(check) != CHECK_FIELDS:
            raise ValueError("Task evidence contains an invalid check record.")
        if (
            not _identifier(check["id"])
            or check["id"] in check_ids
            or check["submission_id"] not in submissions_by_id
            or not _identifier(check["artifact_revision"])
            or not isinstance(check["applicable"], bool)
            or check["result"] not in CHECK_RESULTS
            or check["attested_by"] not in PROVENANCE
        ):
            raise ValueError("Task evidence contains an invalid check record.")
        check_ids.add(check["id"])

    blocker_ids: set[str] = set()
    normalized_blockers = []
    for blocker in blockers:
        if not isinstance(blocker, dict) or set(blocker) != BLOCKER_FIELDS:
            raise ValueError("Task evidence contains an invalid blocker record.")
        if (
            not _identifier(blocker["id"])
            or blocker["id"] in blocker_ids
            or blocker["task_id"] not in ids
            or blocker["category"] not in BLOCKER_CATEGORIES
            or blocker["attested_by"] not in PROVENANCE
            or blocker["unblocked_at"] is not None
            and not isinstance(blocker["unblocked_at"], str)
        ):
            raise ValueError("Task evidence contains an invalid blocker record.")
        blocker_ids.add(blocker["id"])
        normalized = {
            **blocker,
            "blocked_at": _timestamp(blocker["blocked_at"], label="blocked_at"),
            "unblocked_at": (
                _timestamp(blocker["unblocked_at"], label="unblocked_at")
                if blocker["unblocked_at"] is not None
                else None
            ),
        }
        if normalized["unblocked_at"] is not None and (
            dt.datetime.fromisoformat(normalized["unblocked_at"])
            < dt.datetime.fromisoformat(normalized["blocked_at"])
        ):
            raise ValueError("Task evidence has a reversed blocker interval.")
        normalized_blockers.append(normalized)
    return {
        **value,
        "as_of": normalized_stamp,
        "blockers": normalized_blockers,
    }


def read_file(path: Path) -> dict[str, Any]:
    try:
        fd = os.open(
            path,
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0),
        )
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.getuid()
                or info.st_mode & 0o077
                or info.st_size > MAX_BYTES
            ):
                raise ValueError(
                    "Task evidence must be a private regular file owned by the current user (maximum 1 MiB)."
                )
            raw = stream.read(MAX_BYTES + 1)
            if len(raw) > MAX_BYTES:
                raise ValueError("Task evidence exceeds the 1 MiB limit.")
            value = json.loads(raw, object_pairs_hook=_unique_object)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, RecursionError):
        raise ValueError(
            "Could not safely read the selected task evidence file."
        ) from None
    return validate(value)


def binding_owners(value: dict[str, Any]) -> dict[tuple[str, str], set[str]]:
    owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    for task in value["tasks"]:
        for binding in task["bindings"]:
            owners[(binding["trace_id"], binding["turn_id"])].add(task["id"])
    return dict(owners)


def lifecycle_summary(value: dict[str, Any]) -> dict[str, Any]:
    """Summarize only explicit selected lifecycle identities and endpoints."""
    submissions = value["submissions"]
    by_submission = {item["id"]: item for item in submissions}
    repairs = [
        item
        for item in submissions
        if item["prior_submission_id"] is not None
        and by_submission[item["prior_submission_id"]]["disposition"] == "rejected"
        and item["artifact_revision"]
        != by_submission[item["prior_submission_id"]]["artifact_revision"]
    ]
    rejected_without_new_revision = sum(
        item["prior_submission_id"] is not None
        and by_submission[item["prior_submission_id"]]["disposition"] == "rejected"
        and item["artifact_revision"]
        == by_submission[item["prior_submission_id"]]["artifact_revision"]
        for item in submissions
    )
    checks = value["checks"]
    applicable = [item for item in checks if item["applicable"]]
    matching = [
        item
        for item in applicable
        if item["artifact_revision"]
        == by_submission[item["submission_id"]]["artifact_revision"]
    ]
    mismatches = len(applicable) - len(matching)
    durations = []
    invalid_intervals = 0
    unresolved = 0
    for blocker in value["blockers"]:
        if blocker["unblocked_at"] is None:
            unresolved += 1
            continue
        seconds = (
            dt.datetime.fromisoformat(blocker["unblocked_at"])
            - dt.datetime.fromisoformat(blocker["blocked_at"])
        ).total_seconds()
        if seconds < 0:
            invalid_intervals += 1
        else:
            durations.append(seconds)
    ordered_durations = sorted(durations)

    def percentile(p: float) -> float | None:
        if not ordered_durations:
            return None
        return ordered_durations[math.ceil(p * len(ordered_durations)) - 1]

    return {
        "evidence_class": "operator_supplied_lifecycle_attestation",
        "submissions": {
            "records": len(submissions),
            "by_disposition": {
                item: sum(record["disposition"] == item for record in submissions)
                for item in SUBMISSION_DISPOSITIONS
            },
            "repair_rounds_after_rejected_predecessor": len(repairs),
            "rejected_predecessors_without_new_revision": rejected_without_new_revision,
            "interpretation": (
                "A repair round requires an explicit rejected predecessor and a "
                "different artifact revision; edits and timestamps are not inferred."
            ),
        },
        "checks": {
            "records": len(checks),
            "applicable": len(applicable),
            "matching_submitted_revision": len(matching),
            "revision_mismatches": mismatches,
            "revision_consistency": len(matching) / len(applicable)
            if applicable
            else None,
            "result_by_category": {
                item: sum(record["result"] == item for record in checks)
                for item in CHECK_RESULTS
            },
            "interpretation": (
                "Applicable checks match only their explicitly selected submission "
                "and artifact revision; a check result does not prove task correctness."
            ),
        },
        "blockers": {
            "records": len(value["blockers"]),
            "by_category": {
                item: sum(record["category"] == item for record in value["blockers"])
                for item in BLOCKER_CATEGORIES
            },
            "duration_seconds": {
                "reported": len(durations),
                "unresolved": unresolved,
                "invalid": invalid_intervals,
                "sum": sum(durations) if durations else None,
                "p50": percentile(0.5),
                "p95": percentile(0.95),
                "quantile_method": "nearest-rank (ceil(p*n)-1)",
            },
            "interpretation": (
                "Only explicit blocker intervals are counted. Open blockers are "
                "censored, and reversed endpoints are invalid rather than negative time."
            ),
        },
        "limitations": [
            "Lifecycle records are selected operator attestations, not automatically collected history.",
            "No task, artifact, check, rejection, blocker category or interval is inferred from titles, timing, trace text or check output.",
            "A selected check result is evidence about that declared check only, not universal task acceptance.",
        ],
    }


def summarize(
    value: dict[str, Any],
    turns: set[tuple[str, str]],
    include_identifiers: bool = False,
    computed_at: dt.datetime | None = None,
) -> dict[str, Any]:
    if computed_at is None:
        computed_at = dt.datetime.now(dt.timezone.utc)
    elif computed_at.tzinfo is None or computed_at.utcoffset() is None:
        raise ValueError("Task evidence report time must include a timezone.")
    computed_at = computed_at.astimezone(dt.timezone.utc)
    as_of = dt.datetime.fromisoformat(value["as_of"])
    age_seconds = (computed_at - as_of).total_seconds()
    tasks = value["tasks"]
    ids = {task["id"] for task in tasks}
    bindings = binding_owners(value)
    unique = {key for key, owners in bindings.items() if len(owners) == 1}
    result: dict[str, Any] = {
        "evidence_class": "operator_supplied_attestation",
        "as_of": value["as_of"],
        "freshness": {
            "age_seconds": age_seconds,
            "future_dated": age_seconds < 0,
            "interpretation": "Age relative to report computed_at; no stale threshold is applied and age does not verify attestation claims.",
        },
        "task_records": len(tasks),
        "by_kind": {key: sum(task["kind"] == key for task in tasks) for key in KINDS},
        "by_status": {
            key: sum(task["status"] == key for task in tasks) for key in STATUSES
        },
        "by_kind_and_status": {
            kind: {
                status: sum(
                    task["kind"] == kind and task["status"] == status for task in tasks
                )
                for status in STATUSES
            }
            for kind in KINDS
        },
        "by_validation": {
            key: sum(task["validation"] == key for task in tasks) for key in VALIDATIONS
        },
        "by_attested_by": {
            key: sum(task["attested_by"] == key for task in tasks) for key in PROVENANCE
        },
        "completed_records_with_pass_attested": sum(
            task["status"] == "completed" and task["validation"] == "passed"
            for task in tasks
        ),
        "completed_records_without_pass_attested": sum(
            task["status"] == "completed" and task["validation"] != "passed"
            for task in tasks
        ),
        "parent_links_outside_snapshot": sum(
            task["parent_id"] is not None and task["parent_id"] not in ids
            for task in tasks
        ),
        "tasks_without_bindings": sum(not task["bindings"] for task in tasks),
        "unique_bindings_matched": len(unique & turns),
        "unique_bindings_not_observed": len(unique - turns),
        "ambiguous_bindings": len(bindings) - len(unique),
        "limitations": [
            "Task records and their outcomes are supplied claims, not independently verified facts.",
            "Task snapshot counts are independent of the observation window and session filter and may be incomplete or stale.",
            "An exact ID match does not verify a claimed task relationship; absent turns may be outside the window.",
            "Bindings claimed by multiple tasks are ambiguous; no telemetry or tokens are attributed to them.",
        ],
    }
    if include_identifiers:
        result["tasks"] = [
            {
                **task,
                "bindings": [
                    {
                        **binding,
                        "match": "ambiguous"
                        if len(bindings[(binding["trace_id"], binding["turn_id"])]) > 1
                        else "observed_turn"
                        if (binding["trace_id"], binding["turn_id"]) in turns
                        else "not_observed",
                    }
                    for binding in task["bindings"]
                ],
            }
            for task in tasks
        ]
    if value["schema_version"] == "2.0":
        result["lifecycle"] = lifecycle_summary(value)
        if include_identifiers:
            result["lifecycle"]["records"] = {
                "submissions": value["submissions"],
                "checks": value["checks"],
                "blockers": value["blockers"],
            }
    return result
