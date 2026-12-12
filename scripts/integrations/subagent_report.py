"""Summarize one page of OpenCode V2 child sessions without reading messages."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from integrations import agent_report

MAX_SESSIONS = 200
TOKEN_KEYS = ("input", "output", "reasoning", "cache_read", "cache_write")


def session_page(directory: str | None, limit: int) -> list[dict]:
    query = {"order": "desc", "archived": "false", "limit": str(limit)}
    if directory is not None:
        query["directory"] = directory
    budget = agent_report.ReportBudget(max_seconds=10, max_response_bytes=4 * 1024**2)
    with subprocess.Popen(
        ["opencode", "api", "get", "/api/session?" + urlencode(query)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as cli:
        try:
            with agent_report.enforce_wall_time_budget(budget):
                raw = cli.stdout.read(budget.response_limit() + 1)
                budget.record_response_bytes(len(raw))
                if cli.wait(timeout=budget.request_timeout()):
                    raise ValueError("Session listing failed.")
        finally:
            if cli.poll() is None:
                cli.kill()
    return json.loads(raw)["data"]


def label(value: object) -> str | None:
    if isinstance(value, str) and re.fullmatch(
        r"(?![ps]k-lf-)[a-zA-Z0-9@][a-zA-Z0-9@._:/+-]{0,127}", value
    ):
        return value
    return None


def selection(row: dict) -> tuple:
    model = row.get("model") or {}
    provider, name = label(model.get("providerID")), label(model.get("id"))
    variant = label(model.get("variant"))
    if not provider or not name or ("variant" in model and not variant):
        return None, None, None
    return provider, name, variant


def usage(row: dict) -> dict:
    tokens = row.get("tokens") or {}
    cache = tokens.get("cache") or {}
    values, excluded = {}, []
    for key in TOKEN_KEYS:
        value = (
            cache.get(key.removeprefix("cache_"))
            if key.startswith("cache_")
            else tokens.get(key)
        )
        if type(value) is int and 0 <= value < 2**53:
            values[key] = value
        elif value is not None:
            excluded.append(key)
    return {"usageDetails": values, "usageDetailsExcluded": excluded}


def report(rows: list[dict], directory: str | None, limit: int) -> dict:
    if not isinstance(rows, list) or len(rows) > limit:
        raise ValueError("Invalid session page.")
    index = {}
    for row in rows:
        location = row["location"]["directory"]
        key = row["projectID"], row["id"]
        if (
            not all(isinstance(s, str) and s for s in (*key, location))
            or (directory is not None and directory != location)
            or row["time"].get("archived") is not None
            or key in index
        ):
            raise ValueError("Ambiguous or out-of-scope session.")
        index[key] = row

    groups = defaultdict(list)
    comparisons = Counter()
    for (project, session), row in index.items():
        parent_id = row.get("parentID")
        if parent_id is None or row.get("fork") is not None:
            continue
        if not isinstance(parent_id, str) or not parent_id or session == parent_id:
            raise ValueError("Invalid parent identity.")
        model = selection(row)
        group = (label(row.get("agent")), *model)
        groups[group].append(usage(row))
        parent = index.get((project, parent_id))
        if parent is None:
            comparisons["parent_not_in_project_sample"] += 1
        elif parent["location"]["directory"] != row["location"]["directory"]:
            comparisons["different_location"] += 1
        else:
            parent_model = selection(parent)
            if not model[0] or not parent_model[0]:
                comparisons["unknown_model"] += 1
            else:
                comparisons["same" if model == parent_model else "different"] += 1

    return {
        "schema_version": "1.0",
        "source": "opencode_v2_session_list",
        "scope": "directory" if directory is not None else "all_directories",
        "archived": False,
        "session_limit": limit,
        "sessions_sampled": len(rows),
        "limit_reached": len(rows) == limit,
        "child_sessions": sum(comparisons.values()),
        "parent_selection_comparison": dict(comparisons),
        "by_stored_selection": [
            {
                "agent": agent,
                "provider": provider,
                "model": model,
                "variant": variant,
                "sessions": len(items),
                "session_tokens": agent_report.usage_summary(
                    items, TOKEN_KEYS, schema_version="2.0"
                ),
            }
            for (agent, provider, model, variant), items in groups.items()
        ],
        "limitations": [
            "Stored selections can change. They do not prove inheritance or the model used for each generation.",
            "Session token fields can overlap. They do not establish spend or task quality.",
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limit", type=int, default=MAX_SESSIONS)
    parser.add_argument(
        "--all-directories",
        action="store_true",
        help="include other directories instead of PROJECT or the working directory",
    )
    args = parser.parse_args()
    if not 1 <= args.limit <= MAX_SESSIONS:
        parser.error(f"--limit must be between 1 and {MAX_SESSIONS}")
    try:
        directory = None
        if not args.all_directories:
            path = Path(os.getenv("PROJECT") or ".").resolve(strict=True)
            if not path.is_dir():
                raise ValueError("Expected a directory.")
            directory = str(path)
        rows = session_page(directory, args.limit)
        result = report(rows, directory, args.limit)
    except (
        OSError,
        subprocess.SubprocessError,
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        RecursionError,
    ):
        # Neither CLI diagnostics nor arbitrary session metadata belong in output.
        print(
            "Cannot read a bounded OpenCode V2 session page. Check PROJECT and the service.",
            file=sys.stderr,
        )
        return 1
    print(json.dumps(result, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
