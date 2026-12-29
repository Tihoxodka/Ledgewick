#!/usr/bin/env python3
"""Keeps the clocks of an NVIDIA card up during a talk, for a server without admin rights.

gpu_clocks.py <user> <lowest core MHz> <highest core MHz> <memory MHz>, started as root. It understands only "lock", "unlock" and
"status" over a Unix socket, only from that user, and resets the clocks when the program that asked for them is gone or when it
stops itself. The numbers for a card are in catalog/models.yaml. Needs only the Python of the system.
"""

from __future__ import annotations

import ctypes
import os
import pwd
import signal
import socket
import struct
import sys
import time

SOCK_PATH = os.environ.get("LEDGEWICK_CLOCKS_SOCK", "/run/ledgewick-clocks/ctl.sock")
ALLOW_USER, GPU_MIN_MHZ, GPU_MAX_MHZ, MEM_LOCK_MHZ = sys.argv[1], *map(int, sys.argv[2:5])
POLL_SECONDS = 5.0


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    stat_path = f"/proc/{pid}/stat"
    try:
        with open(stat_path, "r", encoding="ascii", errors="replace") as f:
            data = f.read()
        # Format: "<pid> (<comm>) <state> ..."
        rparen = data.rfind(")")
        if rparen != -1:
            rest = data[rparen + 2 :].split()
            if rest and rest[0] in ("Z", "X", "x"):
                return False
        return True
    except OSError:
        return False


class NvmlController:
    def __init__(self) -> None:
        self._lib = ctypes.CDLL("libnvidia-ml.so.1")
        rc = self._lib.nvmlInit_v2()
        if rc != 0:
            raise RuntimeError(f"nvmlInit_v2 failed: rc={rc}")
        self._handle = ctypes.c_void_p()
        rc = self._lib.nvmlDeviceGetHandleByIndex_v2(0, ctypes.byref(self._handle))
        if rc != 0:
            self._lib.nvmlShutdown()
            raise RuntimeError(f"nvmlDeviceGetHandleByIndex_v2 failed: rc={rc}")

    def lock(self) -> bool:
        rc1 = self._lib.nvmlDeviceSetGpuLockedClocks(
            self._handle, ctypes.c_uint(GPU_MIN_MHZ), ctypes.c_uint(GPU_MAX_MHZ)
        )
        rc2 = self._lib.nvmlDeviceSetMemoryLockedClocks(
            self._handle, ctypes.c_uint(MEM_LOCK_MHZ), ctypes.c_uint(MEM_LOCK_MHZ)
        )
        return rc1 == 0 and rc2 == 0

    def unlock(self) -> bool:
        rc1 = self._lib.nvmlDeviceResetGpuLockedClocks(self._handle)
        rc2 = self._lib.nvmlDeviceResetMemoryLockedClocks(self._handle)
        return rc1 == 0 and rc2 == 0

    def shutdown(self) -> None:
        try:
            self.unlock()
        finally:
            try:
                self._lib.nvmlShutdown()
            except Exception:
                pass


def main() -> int:
    pw = pwd.getpwnam(ALLOW_USER)
    allowed_uids = {0, pw.pw_uid}

    nvml = NvmlController()
    running = True
    locked = False
    holder_pid: int | None = None

    def _stop(_signum: int, _frame: object) -> None:
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    sock_dir = os.path.dirname(SOCK_PATH)
    os.makedirs(sock_dir, mode=0o755, exist_ok=True)
    try:
        os.unlink(SOCK_PATH)
    except FileNotFoundError:
        pass

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        old_umask = os.umask(0o177)
        try:
            srv.bind(SOCK_PATH)
        finally:
            os.umask(old_umask)
        os.chown(SOCK_PATH, pw.pw_uid, pw.pw_gid)
        os.chmod(SOCK_PATH, 0o600)
        srv.listen(8)
        srv.settimeout(POLL_SECONDS)
        print(
            f"ledgewick-gpu-clocks listening on {SOCK_PATH} for uid={pw.pw_uid}",
            flush=True,
        )

        while running:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                if locked and holder_pid is not None and not _pid_alive(holder_pid):
                    print(
                        f"holder pid {holder_pid} exited; auto-unlocking GPU clocks",
                        flush=True,
                    )
                    nvml.unlock()
                    locked = False
                    holder_pid = None
                continue
            except OSError:
                if not running:
                    break
                time.sleep(0.1)
                continue

            with conn:
                conn.settimeout(1.0)
                try:
                    cred = conn.getsockopt(
                        socket.SOL_SOCKET, socket.SO_PEERCRED, 12
                    )
                    peer_pid, peer_uid, _peer_gid = struct.unpack("3i", cred)
                    if peer_uid not in allowed_uids:
                        conn.sendall(b"err\n")
                        continue
                    raw = conn.recv(64)
                    cmd = raw.decode("ascii", errors="ignore").strip().lower()
                    if cmd == "lock":
                        if nvml.lock():
                            locked = True
                            holder_pid = peer_pid
                            conn.sendall(b"ok\n")
                        else:
                            conn.sendall(b"err\n")
                    elif cmd == "unlock":
                        ok = nvml.unlock()
                        locked = False
                        holder_pid = None
                        conn.sendall(b"ok\n" if ok else b"err\n")
                    elif cmd == "status":
                        conn.sendall(b"locked\n" if locked else b"unlocked\n")
                    else:
                        conn.sendall(b"err\n")
                except OSError:
                    pass
    finally:
        srv.close()
        try:
            os.unlink(SOCK_PATH)
        except FileNotFoundError:
            pass
        nvml.shutdown()
        print("ledgewick-gpu-clocks stopped; GPU clocks reset", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
