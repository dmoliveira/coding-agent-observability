"""Safety and scheduling checks for the optional macOS LaunchAgent."""

from __future__ import annotations

import os
import plistlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from stack import keepalive


class KeepaliveTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.script = self.root / "scripts" / "stack" / "keepalive.py"
        self.plist = self.root / "LaunchAgents" / "keepalive.plist"
        self.log = self.root / "Logs" / "keepalive.log"
        for name, value in (
            ("ROOT", self.root),
            ("SCRIPT", self.script),
            ("MANAGE", self.root / "scripts" / "stack" / "manage.py"),
            ("PLIST_PATH", self.plist),
            ("LOG_PATH", self.log),
        ):
            patcher = mock.patch.object(keepalive, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        platform = mock.patch.object(keepalive.sys, "platform", "darwin")
        platform.start()
        self.addCleanup(platform.stop)

    def test_enable_writes_private_launch_agent_pinning_context(self) -> None:
        with (
            mock.patch.object(keepalive, "load_config", return_value={}),
            mock.patch.object(keepalive, "_context", return_value="desktop-linux"),
            mock.patch.object(keepalive, "_application_installed", return_value=True),
            mock.patch.object(
                keepalive.shutil, "which", return_value="/usr/local/bin/docker"
            ),
            mock.patch.object(keepalive, "_loaded_service", return_value=(False, "")),
            mock.patch.object(keepalive, "_launchctl") as launchctl,
        ):
            self.assertEqual(keepalive.enable(), 0)

        agent = plistlib.loads(self.plist.read_bytes())
        self.assertEqual(agent["Label"], keepalive.LABEL)
        self.assertEqual(
            agent["EnvironmentVariables"]["DOCKER_CONTEXT"], "desktop-linux"
        )
        self.assertEqual(agent["StartInterval"], keepalive.INTERVAL_SECONDS)
        self.assertTrue(agent["RunAtLoad"])
        self.assertEqual(
            agent["ProgramArguments"],
            [sys.executable, str(self.script), "check"],
        )
        self.assertEqual(self.plist.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.log.stat().st_mode & 0o777, 0o600)
        launchctl.assert_called_once_with(
            "bootstrap", f"gui/{os.getuid()}", str(self.plist)
        )

    def test_enable_refuses_missing_selected_runtime_without_installing(self) -> None:
        with (
            mock.patch.object(keepalive, "load_config", return_value={}),
            mock.patch.object(keepalive, "_context", return_value="orbstack"),
            mock.patch.object(keepalive, "_application_installed", return_value=False),
            self.assertRaisesRegex(ValueError, "OrbStack.app is not installed"),
        ):
            keepalive.enable()
        self.assertFalse(self.plist.exists())

    def test_launch_path_includes_runtime_bundle_helpers(self) -> None:
        helper_directory = self.root / "Docker.app" / "Contents" / "Resources" / "bin"
        helper_directory.mkdir(parents=True)
        with mock.patch.object(
            keepalive,
            "_application_bundle",
            return_value=self.root / "Docker.app",
        ):
            path = keepalive._launch_path("/opt/homebrew/bin/docker", "desktop-linux")
        self.assertIn(str(helper_directory), path.split(os.pathsep))

    def test_disable_unloads_and_removes_only_this_checkouts_agent(self) -> None:
        self.plist.parent.mkdir(parents=True)
        self.plist.write_bytes(keepalive._plist("orbstack", "/usr/local/bin/docker"))
        self.plist.chmod(0o600)
        with (
            mock.patch.object(
                keepalive,
                "_loaded_service",
                return_value=(True, str(self.script)),
            ),
            mock.patch.object(keepalive, "_launchctl") as launchctl,
        ):
            self.assertEqual(keepalive.disable(quiet=True), 0)
        self.assertFalse(self.plist.exists())
        launchctl.assert_called_once_with(
            "bootout", f"gui/{os.getuid()}/{keepalive.LABEL}"
        )

    def test_disable_refuses_service_from_another_checkout(self) -> None:
        with (
            mock.patch.object(
                keepalive,
                "_loaded_service",
                return_value=(True, "/other/checkout/scripts/stack/keepalive.py"),
            ),
            mock.patch.object(keepalive, "_launchctl") as launchctl,
            self.assertRaisesRegex(ValueError, "another checkout"),
        ):
            keepalive.disable()
        launchctl.assert_not_called()

    def test_check_starts_runtime_when_engine_is_unavailable(self) -> None:
        with (
            mock.patch.dict(os.environ, {"DOCKER_CONTEXT": "orbstack"}),
            mock.patch.object(keepalive, "load_config", return_value={}),
            mock.patch.object(keepalive, "docker_engine_is_recent", return_value=False),
            mock.patch.object(keepalive.subprocess, "run") as run,
        ):
            self.assertEqual(keepalive.check(), 1)
        run.assert_called_once_with(
            ["/usr/bin/open", "-a", "OrbStack"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            check=True,
            timeout=30,
        )

    def test_check_starts_docker_desktop_for_desktop_linux_context(self) -> None:
        with (
            mock.patch.dict(os.environ, {"DOCKER_CONTEXT": "desktop-linux"}),
            mock.patch.object(keepalive, "load_config", return_value={}),
            mock.patch.object(keepalive, "docker_engine_is_recent", return_value=False),
            mock.patch.object(keepalive.subprocess, "run") as run,
        ):
            self.assertEqual(keepalive.check(), 1)
        run.assert_called_once_with(
            ["/usr/bin/open", "-a", "Docker"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            check=True,
            timeout=30,
        )

    def test_check_reconciles_when_a_compose_service_is_stopped(self) -> None:
        outputs = iter(
            (
                subprocess.CompletedProcess([], 0, "web\nworker\n", ""),
                subprocess.CompletedProcess([], 0, "web\n", ""),
            )
        )
        with (
            mock.patch.dict(os.environ, {"DOCKER_CONTEXT": "orbstack"}),
            mock.patch.object(keepalive, "load_config", return_value={}),
            mock.patch.object(keepalive, "docker_engine_is_recent", return_value=True),
            mock.patch.object(
                keepalive, "run_compose", side_effect=lambda *a, **k: next(outputs)
            ),
            mock.patch.object(
                keepalive.subprocess,
                "run",
                return_value=subprocess.CompletedProcess([], 0),
            ) as run,
        ):
            self.assertEqual(keepalive.check(), 0)
        run.assert_called_once_with(
            [sys.executable, str(self.root / "scripts" / "stack" / "manage.py"), "up"],
            cwd=self.root,
            check=False,
        )

    def test_check_does_not_reconcile_a_running_stack(self) -> None:
        outputs = iter(
            (
                subprocess.CompletedProcess([], 0, "web\n", ""),
                subprocess.CompletedProcess([], 0, "web\n", ""),
            )
        )
        with (
            mock.patch.dict(os.environ, {"DOCKER_CONTEXT": "orbstack"}),
            mock.patch.object(keepalive, "load_config", return_value={}),
            mock.patch.object(keepalive, "docker_engine_is_recent", return_value=True),
            mock.patch.object(
                keepalive, "run_compose", side_effect=lambda *a, **k: next(outputs)
            ),
            mock.patch.object(keepalive.subprocess, "run") as run,
        ):
            self.assertEqual(keepalive.check(), 0)
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
