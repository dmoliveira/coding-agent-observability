"""Summarize one page of OpenCode V2 child sessions without reading messages."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from collections.abc import Iterable
from itertools import chain
from pathlib import Path
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from integrations import report_core

MAX_SESSIONS = 200
COMPACT_SELECTIONS = 5
TOKEN_KEYS = ("input", "output", "reasoning", "cache_read", "cache_write")


def session_page(directory: str | None, limit: int) -> list[dict]:
    query = {"order": "desc", "archived": "false", "limit": str(limit)}
    if directory is not None:
        query["directory"] = directory
    budget = report_core.ReportBudget(
        max_seconds=10, max_response_bytes=report_core.MAX_RESPONSE
    )
    with subprocess.Popen(
        ["opencode", "api", "get", "/api/session?" + urlencode(query)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as cli:
        try:
            with report_core.enforce_wall_time_budget(budget):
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


def fanout(links: Iterable[tuple[str, tuple[str, str, str]]]) -> dict:
    """Keep off-page references separate from verified same-location parents."""
    matched, absent = Counter(), Counter()
    for comparison, ref in links:
        if comparison == "parent_not_in_project_sample":
            absent[ref] += 1
        elif comparison in ("same", "different", "unknown_model"):
            matched[ref] += 1
    return {
        "matched_parents": len(matched),
        "max_children_per_matched_parent": max(matched.values(), default=None),
        "unmatched_parent_refs": len(absent),
        "max_children_per_unmatched_ref": max(absent.values(), default=None),
    }


def report(
    rows: list[dict], directory: str | None, limit: int, *, compact: bool = False
) -> dict:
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
    links = defaultdict(list)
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
            comparison = "parent_not_in_project_sample"
        elif parent["location"]["directory"] != row["location"]["directory"]:
            comparison = "different_location"
        else:
            parent_model = selection(parent)
            if not model[0] or not parent_model[0]:
                comparison = "unknown_model"
            else:
                comparison = "same" if model == parent_model else "different"
        comparisons[comparison] += 1
        if compact:
            # Private grouping keys never enter the serialized report.
            ref = project, row["location"]["directory"], parent_id
            links[group].append((comparison, ref))

    result = {
        "schema_version": "aiobs.subagent-routing.v1" if compact else "1.0",
        "source": "opencode_v2_session_list",
        "scope": "directory" if directory is not None else "all_directories",
        "archived": False,
        "session_limit": limit,
        "sessions_sampled": len(rows),
        "limit_reached": len(rows) == limit,
        "child_sessions": sum(comparisons.values()),
        "parent_selection_comparison": dict(comparisons),
        "by_stored_selection": [],
        "limitations": [
            "Stored selections can change. They do not prove inheritance or the model used for each generation.",
            "Session token fields can overlap. They do not establish spend or task quality.",
        ],
    }
    selections = list(groups)
    if compact:
        selections.sort(
            key=lambda key: (-len(groups[key]), *(part or "" for part in key))
        )
        omitted = selections[COMPACT_SELECTIONS:]
        selections = selections[:COMPACT_SELECTIONS]
        result.update(
            fanout=fanout(chain.from_iterable(links.values())),
            omitted_selections=len(omitted),
            omitted_child_sessions=sum(len(groups[key]) for key in omitted),
        )

    for key in selections:
        agent, provider, model, variant = key
        tokens = report_core.usage_summary(
            groups[key], TOKEN_KEYS, schema_version="2.0"
        )
        item = {
            "agent": agent,
            "provider": provider,
            "model": model,
            "variant": variant,
            "sessions": len(groups[key]),
            "session_tokens": tokens,
        }
        if compact:
            item["fanout"] = fanout(links[key])
            item["parent_selection_comparison"] = dict(
                Counter(comparison for comparison, _ in links[key])
            )
            item["session_tokens"] = {
                k: v for k, v in tokens.items() if v["reported"] or v["excluded"]
            }
        result["by_stored_selection"].append(item)
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limit", type=int, default=MAX_SESSIONS)
    parser.add_argument(
        "--compact",
        action="store_true",
        help=f"show parent fan-out and the {COMPACT_SELECTIONS} most frequent child selections",
    )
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
        result = report(rows, directory, args.limit, compact=args.compact)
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
    if args.compact:
        print(json.dumps(result, separators=(",", ":"), allow_nan=False))
    else:
        print(json.dumps(result, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
