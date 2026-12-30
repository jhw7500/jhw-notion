"""Inspect and quarantine a runtime v2 record whose registration or retirement was interrupted, under its writer lock."""
import argparse
from contextlib import ExitStack
import fcntl
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time


def identity(st):
    return f"{st.st_dev}:{st.st_ino}:{st.st_ctime_ns}"


def lock(stack, path, busy, wait=0):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    stack.callback(os.close, fd)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1:
        raise ValueError(f"invalid lock: {path}")
    deadline = time.monotonic() + wait
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return st
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise ValueError(busy) from None
            time.sleep(0.005)


# Retirement renames the record, then removes manifest.json, lease and the directory in that order.
PRIVATE = r"\.(?:creating\.{0}-[0-9a-f]{{32}}|retired\.{0}-[0-9a-f]{{32}}\.[0-9a-f]{{32}})"


def inspect_or_move(root, relative, expected=None, destination=None):
    if re.fullmatch("sessions/" + PRIVATE.format("s"), relative):
        index = root / "session-index.lock"
    elif re.fullmatch("invocations/b-[0-9a-f]{64}/" + PRIVATE.format("i"), relative):
        index = root / "invocation-index" / (relative.split("/")[1] + ".lock")
    else:
        raise ValueError("unexpected registration path")
    item = root / relative
    if item.resolve(strict=True) != item or index.resolve(strict=True) != index:
        raise ValueError("unexpected symbolic link")

    with ExitStack() as stack:
        # createV2Record and retirement use this same exclusive namespace index. Sessions may stay open, so wait for
        # a call that is registering, and keep the index for less time than such a call waits for it (1.5 s).
        index_stat = lock(stack, index, "다른 호출이 등록 잠금을 놓지 않음", wait=2)
        info = item.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError("unexpected registration directory")
        if time.time_ns() - info.st_mtime_ns <= 600_000_000_000:
            ready = time.strftime("%H:%M", time.localtime(info.st_mtime + 660))
            raise ValueError(f"생긴 지 10분이 지나지 않음, {ready}부터 옮길 수 있음")
        entries = os.listdir(item)
        lease_id = "-"
        if entries == ["lease"]:
            lease = item / "lease"
            try:
                probe = subprocess.run(["fuser", str(lease)], capture_output=True, text=True, timeout=1)
            except subprocess.TimeoutExpired:
                raise ValueError("lease를 확인하지 못함: fuser가 1초 안에 끝나지 않음") from None
            if probe.returncode == 0:
                raise ValueError(f"사용 중인 프로세스가 있음: {' '.join(probe.stdout.split())}")
            if probe.returncode != 1 or probe.stderr.strip():
                raise ValueError("lease를 확인하지 못함")
            lease_id = identity(lock(stack, lease, "사용 중인 lease"))
        elif entries:
            raise ValueError("예상하지 못한 파일이 있음")
        token = ",".join((identity(index_stat), identity(info), lease_id))
        if expected is None:
            return token
        if token != expected:
            raise ValueError("registration changed after inspection")
        # The caller creates a fresh private quarantine root for this approval.
        target = destination / relative
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if os.path.lexists(target):
            raise FileExistsError(target)
        os.rename(item, target)
        return str(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("relative")
    parser.add_argument("--move", nargs=2, metavar=("TOKEN", "QUARANTINE"))
    args = parser.parse_args()
    try:
        move = (args.move[0], Path(args.move[1])) if args.move else ()
        print(inspect_or_move(args.root, args.relative, *move))
    except (OSError, ValueError) as error:
        sys.exit(str(error))
