#!/usr/bin/env python3
"""Restart this checkout's bridge on macOS or Linux."""
import fcntl
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
ENTRY = ROOT / "src/index.js"
DATA = ROOT / "data"
LOG = DATA / "bridge.log"


def bridge_pids():
    listing = subprocess.check_output(
        ["ps", "-ww", "-U", str(os.getuid()), "-o", "pid=,command="], text=True
    )
    entry_pattern = r"(?:\./)?src/index\.js|" + re.escape(str(ENTRY))
    command = re.compile(r"(?:/[^\s]*/)?node\s+(" + entry_pattern + r")")
    for line in listing.splitlines():
        pid, args = line.strip().split(None, 1)
        match = command.fullmatch(args)
        if not match:
            continue
        if Path(match[1]).is_absolute():
            yield int(pid)
            continue
        if sys.platform == "darwin":
            cwd = subprocess.run(
                ["lsof", "-a", "-p", pid, "-d", "cwd", "-Fn"],
                capture_output=True, text=True
            )
            if cwd.returncode and alive(int(pid)):
                sys.exit(f"无法核实进程 {pid} 的工作目录，重启已中止。")
            same_root = f"n{ROOT}" in cwd.stdout.splitlines()
        else:
            same_root = Path(f"/proc/{pid}/cwd").resolve() == ROOT
        if same_root:
            yield int(pid)


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def restart():
    subprocess.run(["node", "-e", "require('node:sqlite')"], check=True)
    with LOG.open("ab") as log:
        old = list(bridge_pids())
        for pid in old:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        deadline = time.monotonic() + 15
        while any(alive(pid) for pid in old):
            if time.monotonic() >= deadline:
                sys.exit("等待旧进程退出超时，请检查桥接进程。")
            time.sleep(0.2)
        proc = subprocess.Popen(
            ["node", "src/index.js"], cwd=ROOT, stdin=subprocess.DEVNULL,
            stdout=log, stderr=subprocess.STDOUT, start_new_session=True
        )
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            print(f"桥接进程已启动（PID {proc.pid}），日志见 {LOG}")
            return
        sys.exit(f"桥接启动后退出（退出码 {proc.returncode}），日志见 {LOG}")


if __name__ == "__main__":
    os.umask(0o077)
    DATA.mkdir(exist_ok=True)
    with (DATA / "restart.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("已有重启操作正在进行。")
        restart()
