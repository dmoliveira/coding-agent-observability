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
