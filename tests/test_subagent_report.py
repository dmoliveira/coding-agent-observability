"""Check bounded OpenCode child-session groupings and their evidence limits."""

import contextlib
import io
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from integrations import subagent_report as subagents


def session(key, **fields):
    return {
        "id": key,
        "projectID": "private-project",
        "location": {"directory": "/private/path"},
        "agent": "general",
        "model": {"providerID": "p", "id": "model", "variant": "low"},
        "time": {},
        "title": "PRIVATE TITLE",
        "metadata": {"private": "PRIVATE DATA"},
        **fields,
    }


class SubagentReportTests(unittest.TestCase):
    def test_compare_only_explicit_same_location_pairs(self):
        parent = session(
            "private-parent",
            location={"directory": "/private/path", "metadata": "ignored"},
        )
        child = session(
            "private-child",
            parentID=parent["id"],
            location={"directory": "/private/path", "metadata": "different"},
        )
        rows = [
            child,
            parent,
            session("fork", fork={"sessionID": parent["id"]}),
            dict(child, id="other", model={**child["model"], "variant": "max"}),
            dict(child, id="missing", model=None),
            dict(child, id="moved", location={"directory": "/other"}),
            dict(child, id="foreign", projectID="different"),
            dict(child, id="orphan", parentID="absent"),
        ]
        result = subagents.report(rows, None, len(rows))
        self.assertTrue(result["limit_reached"])
        self.assertEqual(result["child_sessions"], 6)
        self.assertEqual(
            result["parent_selection_comparison"],
            {
                "same": 1,
                "different": 1,
                "unknown_model": 1,
                "different_location": 1,
                "parent_not_in_project_sample": 2,
            },
        )
        groups = result["by_stored_selection"]
        self.assertEqual(
            {g["variant"]: g["sessions"] for g in groups}, {"low": 4, "max": 1, None: 1}
        )
        self.assertNotIn("private", json.dumps(result).lower())

    def test_keep_zero_missing_and_invalid_separate(self):
        child = session("a", parentID="p", tokens={"input": 0, "cache": {"read": 42}})
        other = dict(child, id="b", tokens={"input": False, "output": -2})
        result = subagents.report([child, other], "/private/path", 10)
        usage = result["by_stored_selection"][0]["session_tokens"]
        self.assertEqual(
            usage["input"], {"sum": 0, "reported": 1, "excluded": 1, "missing": 0}
        )
        self.assertEqual(usage["cache_read"]["sum"], 42)
        self.assertEqual(usage["cache_read"]["missing"], 1)
        self.assertIsNone(usage["output"]["sum"])
        self.assertEqual(usage["output"]["excluded"], 1)
        self.assertNotIn("total", usage)

    def test_compact_distinguishes_concentrated_and_distributed_children(self):
        parents = [session(f"private-parent-{i}") for i in range(100)]
        children = [
            session(
                f"private-child-{i}", parentID=p["id"], agent="a" if i < 60 else "b"
            )
            for i, p in enumerate(parents)
        ]
        spread = subagents.report(children + parents, None, 200, compact=True)
        for child in children:
            child["parentID"] = parents[0]["id"]
        concentrated = subagents.report(children + parents, None, 200, compact=True)
        self.assertEqual(spread["fanout"]["matched_parents"], 100)
        self.assertEqual(spread["fanout"]["max_children_per_matched_parent"], 1)
        self.assertEqual(concentrated["fanout"]["matched_parents"], 1)
        self.assertEqual(concentrated["fanout"]["max_children_per_matched_parent"], 100)
        a, b = concentrated["by_stored_selection"]
        self.assertEqual(a["fanout"]["max_children_per_matched_parent"], 60)
        self.assertEqual(b["fanout"]["max_children_per_matched_parent"], 40)
        self.assertIsNone(b["fanout"]["max_children_per_unmatched_ref"])
        self.assertNotIn("private", json.dumps(concentrated).lower())

    def test_compact_separates_absent_moved_and_unknown_model_parents(self):
        child = session("a", parentID="private-absent")
        rows = [
            child,
            dict(child, id="b"),
            dict(child, id="c", location={"directory": "/another"}),
            dict(child, id="d", projectID="another-project"),
            dict(child, id="fork", fork={"sessionID": "a"}),
            session("parent", model=None),
            session("e", parentID="parent"),
            session("f", parentID="parent", location={"directory": "/another"}),
        ]
        result = subagents.report(rows, None, 10, compact=True)
        self.assertEqual(result["child_sessions"], 6)
        self.assertEqual(
            result["fanout"],
            {
                "matched_parents": 1,
                "max_children_per_matched_parent": 1,
                "unmatched_parent_refs": 3,
                "max_children_per_unmatched_ref": 2,
            },
        )
        self.assertEqual(
            result["by_stored_selection"][0]["parent_selection_comparison"],
            {
                "unknown_model": 1,
                "different_location": 1,
                "parent_not_in_project_sample": 4,
            },
        )
        for marker in ("private", "another"):
            self.assertNotIn(marker, json.dumps(result).lower())

    def test_compact_cli_keeps_whole_page_counts_on_one_read(self):
        directory = str(Path.cwd())
        children = [
            session(f"private-{i}", parentID="private-parent", agent=f"agent-{i:03}")
            for i in reversed(range(198))
        ]
        for value in (0, -1):
            children.append(
                session(
                    str(value),
                    parentID="private-parent",
                    agent="top",
                    tokens={"input": value},
                )
            )
        for row in children:
            row["location"]["directory"] = directory
        full = subagents.report(children, directory, 200)
        self.assertEqual(full["schema_version"], "1.0")
        self.assertEqual(len(full["by_stored_selection"]), 199)
        cli = mock.MagicMock()
        page = {"data": children, "cursor": {"next": "PRIVATE CURSOR"}}
        cli.stdout = io.BytesIO(json.dumps(page).encode())
        cli.wait.return_value = 0
        output = io.StringIO()
        with (
            mock.patch.dict(os.environ, {"PROJECT": directory}),
            mock.patch.object(sys, "argv", ["report", "--compact"]),
            mock.patch.object(subprocess, "Popen") as start,
            contextlib.redirect_stdout(output),
        ):
            start.return_value.__enter__.return_value = cli
            self.assertEqual(subagents.main(), 0)
        start.assert_called_once()
        self.assertEqual(urlsplit(start.call_args.args[0][3]).path, "/api/session")
        self.assertNotIn("private", output.getvalue().lower())
        result = json.loads(output.getvalue())
        self.assertEqual(result["schema_version"], "aiobs.subagent-routing.v1")
        self.assertTrue(result["limit_reached"])
        self.assertEqual(result["fanout"]["max_children_per_unmatched_ref"], 200)
        self.assertIsNone(result["fanout"]["max_children_per_matched_parent"])
        self.assertEqual(result["omitted_selections"], 194)
        self.assertEqual(result["omitted_child_sessions"], 194)
        groups = result["by_stored_selection"]
        self.assertEqual(
            [g["agent"] for g in groups],
            ["top", "agent-000", "agent-001", "agent-002", "agent-003"],
        )
        self.assertEqual(
            groups[0]["session_tokens"],
            {"input": {"sum": 0, "reported": 1, "missing": 0, "excluded": 1}},
        )
        self.assertEqual(groups[1]["session_tokens"], {})

    def test_refuse_unscoped_ambiguous_or_over_budget_input(self):
        row = session("a")
        for rows in (
            [dict(row, projectID="")],
            [dict(row, parentID="a")],
            [dict(row, time={"archived": 1})],
            [dict(row, location={"directory": "/other"})],
            [row, row],
            [row, session("b"), session("c")],
        ):
            with self.assertRaises(ValueError):
                subagents.report(rows, "/private/path", 2)

    def test_cli_scopes_one_read_and_suppresses_private_errors(self):
        cli = mock.MagicMock()
        cli.stdout = io.BytesIO(b"PRIVATE INVALID RESULT")
        cli.wait.return_value = 0
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.dict(os.environ, {"PROJECT": str(Path.cwd())}),
            mock.patch.object(sys, "argv", ["report", "--limit", "7"]),
            mock.patch.object(subprocess, "Popen") as start,
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            start.return_value.__enter__.return_value = cli
            self.assertEqual(subagents.main(), 1)
        start.assert_called_once()
        command = start.call_args.args[0]
        self.assertEqual(command[:3], ["opencode", "api", "get"])
        url = urlsplit(command[3])
        self.assertEqual(url.path, "/api/session")
        self.assertEqual(
            parse_qs(url.query),
            {
                "order": ["desc"],
                "archived": ["false"],
                "limit": ["7"],
                "directory": [str(Path.cwd())],
            },
        )
        self.assertEqual(out.getvalue(), "")
        self.assertNotIn("PRIVATE", err.getvalue())
