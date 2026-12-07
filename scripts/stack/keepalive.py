"""Install an opt-in macOS LaunchAgent that reconciles this Compose stack."""

from __future__ import annotations

import os
import plistlib
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "stack" / "keepalive.py"
MANAGE = ROOT / "scripts" / "stack" / "manage.py"
LABEL = "com.ai-observatory.coding-agent-observability.keepalive"
INTERVAL_SECONDS = 60
PLIST_PATH = Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
LOG_PATH = (
    Path.home()
    / "Library"
    / "Logs"
    / "ai-observatory-coding-agent-observability-keepalive.log"
)
RUNTIME_APPS = {
    "default": "Docker",
    "desktop-linux": "Docker",
    "orbstack": "OrbStack",
}

sys.path.insert(0, str(ROOT / "scripts"))
from common import docker_engine_is_recent, load_config, run_compose


def _domain() -> str:
    return f"gui/{os.getuid()}"


def _service_target() -> str:
    return f"{_domain()}/{LABEL}"


def _script_path(root: Path | None = None) -> str:
    root = ROOT if root is None else root
    return str(root / "scripts" / "stack" / "keepalive.py")


def _launchctl(*args: str) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        ["/bin/launchctl", *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    if result.returncode and args[0] not in ("print",):
        detail = (result.stderr or result.stdout).strip()
        raise ValueError(f"launchctl {args[0]} failed: {detail or result.returncode}")
    return result


def _loaded_service() -> tuple[bool, str]:
    result = _launchctl("print", _service_target())
    if result.returncode == 0:
        return True, result.stdout
    if result.returncode == 113 or "Could not find service" in result.stderr:
        return False, result.stderr
    detail = (result.stderr or result.stdout).strip()
    raise ValueError(f"Unable to inspect the LaunchAgent: {detail}")


def _read_agent(path: Path | None = None) -> dict[str, object]:
    path = PLIST_PATH if path is None else path
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
            or info.st_size > 131072
        ):
            raise ValueError(f"LaunchAgent file is unsafe: {path}")
        data = stream.read(131073)
    try:
        value = plistlib.loads(data)
    except (plistlib.InvalidFileException, ValueError) as exc:
        raise ValueError(f"LaunchAgent file is invalid: {path}") from exc
    if not isinstance(value, dict):
        raise TypeError(f"LaunchAgent file is invalid: {path}")
    return value


def _agent_belongs_to_root(agent: dict[str, object], root: Path | None = None) -> bool:
    arguments = agent.get("ProgramArguments")
    return (
        agent.get("Label") == LABEL
        and isinstance(arguments, list)
        and _script_path(root) in arguments
    )


def _agent_context(agent: dict[str, object]) -> str:
    environment = agent.get("EnvironmentVariables")
    if not isinstance(environment, dict):
        raise TypeError("LaunchAgent has invalid environment settings.")
    context = environment.get("DOCKER_CONTEXT")
    if not isinstance(context, str):
        raise TypeError("LaunchAgent does not pin a Docker context.")
    return context


def _loaded_belongs_to_root(output: str, root: Path | None = None) -> bool:
    return _script_path(root) in output


def _context() -> str:
    result = subprocess.run(
        ["docker", "context", "show"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    context = result.stdout.strip()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", context):
        raise ValueError("Docker returned an invalid context name.")
    if context not in RUNTIME_APPS:
        supported = ", ".join(sorted(RUNTIME_APPS))
        raise ValueError(
            f"Docker context {context!r} is not supported by keepalive. "
            f"Supported macOS contexts: {supported}."
        )
    return context


def _application_bundle(name: str) -> Path | None:
    bundles = (
        Path("/Applications") / f"{name}.app",
        Path.home() / "Applications" / f"{name}.app",
    )
    for bundle in bundles:
        if bundle.is_dir():
            return bundle
    mdfind = shutil.which("mdfind")
    if not mdfind:
        return None
    try:
        result = subprocess.run(
            [mdfind, f"kMDItemFSName == '{name}.app'c"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return next(
        (Path(line) for line in result.stdout.splitlines() if Path(line).is_dir()),
        None,
    )


def _application_installed(name: str) -> bool:
    return _application_bundle(name) is not None


def _launch_path(docker_cli: str, context: str) -> str:
    candidates = [
        str(Path(docker_cli).parent),
        str(Path(docker_cli).resolve().parent),
    ]
    bundle = _application_bundle(RUNTIME_APPS[context])
    if bundle is not None:
        candidates.extend(
            str(path)
            for path in (
                bundle / "Contents" / "Resources" / "bin",
                bundle / "Contents" / "MacOS" / "bin",
            )
            if path.is_dir()
        )
    candidates.extend(
        (
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        )
    )
    return os.pathsep.join(dict.fromkeys(candidates))


def _plist(context: str, docker_cli: str) -> bytes:
    return plistlib.dumps(
        {
            "Label": LABEL,
            "ProgramArguments": [sys.executable, str(SCRIPT), "check"],
            "WorkingDirectory": str(ROOT),
            "RunAtLoad": True,
            "StartInterval": INTERVAL_SECONDS,
            "EnvironmentVariables": {
                "DOCKER_CONTEXT": context,
                "PATH": _launch_path(docker_cli, context),
            },
            "StandardOutPath": str(LOG_PATH),
            "StandardErrorPath": str(LOG_PATH),
        },
        fmt=plistlib.FMT_XML,
        sort_keys=True,
    )


def _ensure_private_log(path: Path | None = None) -> None:
    path = LOG_PATH if path is None else path
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = path.parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError(f"Log directory is unsafe: {path.parent}")
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, "ab") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
        ):
            raise ValueError(f"Keepalive log must be private: {path}")


def _write_agent(payload: bytes, path: Path | None = None) -> None:
    path = PLIST_PATH if path is None else path
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = path.parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError(f"LaunchAgent directory is unsafe: {path.parent}")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags, 0o600)
    except FileExistsError:
        existing = _read_agent(path)
        if not _agent_belongs_to_root(existing) or path.read_bytes() != payload:
            raise ValueError(
                f"Refusing to overwrite an existing LaunchAgent: {path}"
            ) from None
        return
    with os.fdopen(fd, "wb") as stream:
        stream.write(payload)
        stream.flush()
        os.fsync(stream.fileno())


def enable() -> int:
    if sys.platform != "darwin":
        raise ValueError("The keepalive LaunchAgent is available only on macOS.")
    if os.getuid() == 0:
        raise ValueError("Install the keepalive LaunchAgent as your normal user.")

    load_config()
    context = _context()
    application = RUNTIME_APPS[context]
    if not _application_installed(application):
        raise ValueError(
            f"{application}.app is not installed. Restore that Docker runtime "
            "before enabling keepalive; the Docker context will not be changed."
        )
    docker_cli = shutil.which("docker")
    if not docker_cli:
        raise ValueError("Docker CLI was not found on PATH.")

    loaded, output = _loaded_service()
    if loaded:
        if not _loaded_belongs_to_root(output):
            raise ValueError(
                "A keepalive LaunchAgent with this label is active from another "
                "checkout; manage it from that checkout."
            )
        if not PLIST_PATH.exists():
            raise ValueError(
                "The keepalive LaunchAgent is loaded but its plist is missing; "
                "run make keepalive-off before enabling it again."
            )
        agent = _read_agent()
        if not _agent_belongs_to_root(agent):
            raise ValueError(
                "The loaded keepalive plist no longer matches this checkout."
            )
        if _agent_context(agent) != context:
            raise ValueError(
                "Keepalive is enabled for another Docker context; run "
                "make keepalive-off before changing contexts."
            )
        print(f"Keepalive is already enabled for Docker context {context}.")
        return 0

    payload = _plist(context, docker_cli)
    _ensure_private_log()
    _write_agent(payload)
    _launchctl("bootstrap", _domain(), str(PLIST_PATH))
    print(
        f"Keepalive enabled for Docker context {context}; it checks at login "
        f"and every {INTERVAL_SECONDS} seconds. Run make keepalive-off to disable."
    )
    return 0


def disable(*, quiet: bool = False) -> int:
    if sys.platform != "darwin":
        if not quiet:
            print("No macOS keepalive LaunchAgent is active.")
        return 0

    loaded, output = _loaded_service()
    if loaded and not _loaded_belongs_to_root(output):
        raise ValueError(
            "A keepalive LaunchAgent with this label is active from another "
            "checkout; manage it from that checkout."
        )

    agent_exists = PLIST_PATH.exists() or PLIST_PATH.is_symlink()
    if agent_exists:
        agent = _read_agent()
        if not _agent_belongs_to_root(agent):
            raise ValueError(
                f"Refusing to remove a LaunchAgent not managed by this checkout: "
                f"{PLIST_PATH}"
            )

    if loaded:
        _launchctl("bootout", _service_target())
    if agent_exists:
        PLIST_PATH.unlink()

    if not quiet:
        print("Keepalive disabled. Running containers were left untouched.")
    return 0


def disable_for_down() -> None:
    """Prevent the scheduled reconciler from undoing an explicit stack stop."""
    if sys.platform != "darwin":
        return
    loaded, _ = _loaded_service()
    if loaded or PLIST_PATH.exists() or PLIST_PATH.is_symlink():
        disable(quiet=True)


def status() -> int:
    if sys.platform != "darwin":
        print("Keepalive LaunchAgent is available only on macOS.")
        return 0

    loaded, output = _loaded_service()
    agent_exists = PLIST_PATH.exists() or PLIST_PATH.is_symlink()
    if loaded and not _loaded_belongs_to_root(output):
        print("Keepalive is enabled from another checkout.")
        return 0
    if agent_exists:
        agent = _read_agent()
        if not _agent_belongs_to_root(agent):
            raise ValueError(
                f"LaunchAgent file is not managed by this checkout: {PLIST_PATH}"
            )
        context = _agent_context(agent)
        if loaded:
            print(f"Keepalive enabled for Docker context {context}.")
        else:
            print(f"Keepalive is installed but not loaded (Docker context {context}).")
        print(f"Log: {LOG_PATH}")
    else:
        print("Keepalive is disabled.")
    return 0


def check() -> int:
    """One scheduled attempt: start the selected runtime or reconcile Compose."""
    if sys.platform != "darwin":
        return 0
    config = load_config()
    context = os.environ.get("DOCKER_CONTEXT") or _context()
    if context not in RUNTIME_APPS:
        raise ValueError(f"Unsupported Docker context {context!r}.")
    application = RUNTIME_APPS[context]
    if not docker_engine_is_recent():
        print(
            f"Docker context {context} is unavailable; starting {application} "
            "and retrying on the next check.",
            file=sys.stderr,
        )
        subprocess.run(
            ["/usr/bin/open", "-a", application],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            check=True,
            timeout=30,
        )
        return 1

    expected = set(
        run_compose(
            config, "config", "--services", capture_output=True, text=True
        ).stdout.splitlines()
    )
    running = set(
        run_compose(
            config,
            "ps",
            "--services",
            "--status",
            "running",
            capture_output=True,
            text=True,
        ).stdout.splitlines()
    )
    if expected <= running:
        return 0
    print("One or more Compose services are stopped; bringing the stack up.")
    return subprocess.run(
        [sys.executable, str(MANAGE), "up"],
        cwd=ROOT,
        check=False,
    ).returncode


def main(action: str) -> int:
    actions = {
        "on": enable,
        "off": disable,
        "status": status,
        "check": check,
    }
    try:
        command = actions[action]
    except KeyError:
        raise ValueError("Expected one of: on, off, status, check.") from None
    return command()


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1]))
    except (
        IndexError,
        KeyError,
        OSError,
        ValueError,
        subprocess.SubprocessError,
        plistlib.InvalidFileException,
    ) as exc:
        print(f"Keepalive command failed: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
