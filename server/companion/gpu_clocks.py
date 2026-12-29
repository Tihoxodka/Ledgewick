"""Keeps the video card awake during a talk.

After a few seconds of silence it drops to 210 MHz, and the first word then comes
about 0.25 s later. Awake it takes about 100 W instead of 11, so only until a minute
of silence. Needs admin rights, an SSH session has them; without them nothing changes.
"""

import asyncio
import atexit
import ctypes
import os
import socket
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from functools import cache

from loguru import logger

from .catalog import load

HOLD_SECONDS = 60
# What to do. The clocks themselves depend on the card, see `_lock_commands`
LOCK, UNLOCK = "lock", "unlock"
UNLOCK_COMMANDS = (("-rgc",), ("-rmc",))

# The clocks stay locked after the server dies, so another process waits for
# its end (the pipe closes however it happens) and unlocks them
_WIN_NO_WINDOW = 0x08000000
_GUARD_KWARGS = f", creationflags={_WIN_NO_WINDOW}" if sys.platform == "win32" else ""
GUARD = f"""
import subprocess, sys
sys.stdin.read()
for args in {UNLOCK_COMMANDS}:
    subprocess.run(["nvidia-smi", *args], capture_output=True{_GUARD_KWARGS})
"""


_NVML_ERROR_NO_PERMISSION = 4
_no_permission = False


class _Nvml:
    """Direct NVML calls (<1 ms) without spawning nvidia-smi."""

    def __init__(self):
        self._lib = None
        self._handle = None
        self._failed = False

    def _ensure(self) -> bool:
        if self._lib is not None:
            return True
        if self._failed:
            return False
        try:
            lib = (
                ctypes.WinDLL("nvml.dll")
                if sys.platform == "win32"
                else ctypes.CDLL("libnvidia-ml.so.1")
            )
            if lib.nvmlInit_v2() != 0:
                self._failed = True
                return False
            handle = ctypes.c_void_p()
            if lib.nvmlDeviceGetHandleByIndex_v2(0, ctypes.byref(handle)) != 0:
                lib.nvmlShutdown()
                self._failed = True
                return False
            self._lib = lib
            self._handle = handle
            atexit.register(self.shutdown)
            return True
        except OSError:
            self._failed = True
            return False

    def apply(self, commands) -> bool | None:
        """Returns True/False if handled via NVML, or None to fall back to nvidia-smi."""
        if not self._ensure():
            return None
        lib, h = self._lib, self._handle
        try:
            for args in commands:
                flag = args[0]
                if flag == "-lgc":
                    lo, hi = map(int, args[1].split(","))
                    rc = lib.nvmlDeviceSetGpuLockedClocks(
                        h, ctypes.c_uint(lo), ctypes.c_uint(hi)
                    )
                elif flag == "-lmc":
                    mhz = int(args[1])
                    rc = lib.nvmlDeviceSetMemoryLockedClocks(
                        h, ctypes.c_uint(mhz), ctypes.c_uint(mhz)
                    )
                elif flag == "-rgc":
                    rc = lib.nvmlDeviceResetGpuLockedClocks(h)
                elif flag == "-rmc":
                    rc = lib.nvmlDeviceResetMemoryLockedClocks(h)
                else:
                    return None
                if rc == _NVML_ERROR_NO_PERMISSION:
                    global _no_permission
                    if not _no_permission:
                        _no_permission = True
                        logger.info(
                            "GPU clock locking disabled: current user lacks NVML permission"
                        )
                    return False
                if rc != 0:
                    return None
            return True
        except Exception:
            return None

    def shutdown(self) -> None:
        if self._lib is not None:
            try:
                self._lib.nvmlShutdown()
            except Exception:
                pass
            self._lib = None
            self._handle = None


_DAEMON_SOCK = os.environ.get("LEDGEWICK_CLOCKS_SOCK", "/run/ledgewick-clocks/ctl.sock")
_using_daemon = False


class _Daemon:
    """Talks to privileged ledgewick-gpu-clocks.service over AF_UNIX (<1 ms)."""

    def __init__(self, path: str = _DAEMON_SOCK):
        self._path = path
        self._missing_logged = False

    def apply(self, what: str) -> bool | None:
        if not os.path.exists(self._path):
            return None
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.settimeout(1.0)
                s.connect(self._path)
                s.sendall(f"{what}\n".encode())
                reply = s.recv(32).decode("ascii", errors="ignore").strip().lower()
            if reply == "ok":
                global _using_daemon
                _using_daemon = True
                return True
            logger.warning(f"GPU clocks daemon replied {reply!r} for {what}")
            return False
        except OSError as e:
            if not self._missing_logged:
                self._missing_logged = True
                logger.warning(f"GPU clocks daemon unavailable at {self._path}: {e}")
            return None


_daemon = _Daemon()
_nvml = _Nvml()


def card_name() -> str:
    """As the driver says it: "NVIDIA GeForce RTX 3080 Ti". Empty without a card."""
    try:
        said = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return said.stdout.splitlines()[0].strip() if said.returncode == 0 and said.stdout.strip() else ""


@cache
def _lock_commands() -> tuple | None:
    """Only for a card whose clocks were measured, other cards are left alone."""
    clocks = load().video_cards.get(card_name())
    return clocks and (("-lgc", "{},{}".format(*clocks["core"])), ("-lmc", str(clocks["memory"])))


def nvidia_smi(what: str) -> bool:
    global _no_permission
    if _no_permission:
        return False
    handled = _daemon.apply(what)
    if handled is not None:
        return handled
    commands = _lock_commands()
    if not commands:
        return False
    if what == UNLOCK:
        commands = UNLOCK_COMMANDS
    handled = _nvml.apply(commands)
    if handled is not None:
        return handled
    extra = (
        {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
        if sys.platform == "win32"
        else {}
    )
    for args in commands:
        done = subprocess.run(
            ["nvidia-smi", *args],
            capture_output=True,
            text=True,
            **extra,
        )
        if done.returncode:
            msg = (done.stdout or done.stderr or "").strip()
            if "permission" in msg.lower():
                _no_permission = True
                logger.info(
                    "GPU clock locking disabled: current user lacks permission for nvidia-smi"
                )
            else:
                logger.warning(f"The video card clocks did not change: {msg}")
            return False
    return True


class Clocks:
    def __init__(self):
        self._held = False
        self._timer: asyncio.TimerHandle | None = None
        self._guard: subprocess.Popen | None = None
        # One thread: lock and unlock must not overtake each other
        self._thread = ThreadPoolExecutor(1)

    def hold(self) -> None:
        """Someone speaks: keep the card awake for one more minute"""
        if self._timer:
            self._timer.cancel()
        loop = asyncio.get_running_loop()
        self._timer = loop.call_later(HOLD_SECONDS, self._release)
        if not self._held:
            self._held = True
            self._thread.submit(self._lock)

    def release_now(self) -> None:
        """Last client disconnected: unlock the card right away instead of waiting HOLD_SECONDS."""
        if self._timer:
            self._timer.cancel()
            self._timer = None
        if self._held:
            self._release()

    def _release(self) -> None:
        self._held = False
        self._timer = None
        self._thread.submit(nvidia_smi, UNLOCK)

    def _lock(self) -> None:
        try:
            ok = nvidia_smi(LOCK)
            if ok and not self._guard and not _using_daemon:
                extra = (
                    {
                        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)
                        | getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0)
                    }
                    if sys.platform == "win32"
                    else {"start_new_session": True}
                )
                self._guard = subprocess.Popen(
                    [sys.executable, "-c", GUARD],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    **extra,
                )
        except OSError as e:
            logger.warning(f"The video card clocks did not change: {e}")


clocks = Clocks()
