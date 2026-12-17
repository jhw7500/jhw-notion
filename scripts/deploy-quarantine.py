"""Inspect and quarantine an interrupted runtime v2 registration under its writer lock."""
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


def lock(stack, path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    stack.callback(os.close, fd)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1:
        raise ValueError(f"invalid lock: {path}")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return st


def inspect_or_move(root, relative, expected=None, destination=None):
    if re.fullmatch(r"sessions/\.creating\.s-[0-9a-f]{32}", relative):
        index = root / "session-index.lock"
    elif re.fullmatch(r"invocations/b-[0-9a-f]{64}/\.creating\.i-[0-9a-f]{32}", relative):
        index = root / "invocation-index" / (relative.split("/")[1] + ".lock")
    else:
        raise ValueError("unexpected registration path")
    item = root / relative
    if item.resolve(strict=True) != item or index.resolve(strict=True) != index:
        raise ValueError("unexpected symbolic link")

    with ExitStack() as stack:
        # createV2Record and retirement use this same exclusive namespace index.
        index_stat = lock(stack, index)
        info = item.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError("unexpected registration directory")
        if time.time_ns() - info.st_mtime_ns <= 600_000_000_000:
            raise ValueError("recent registration")
        entries = os.listdir(item)
        lease_id = "-"
        if entries == ["lease"]:
            lease = item / "lease"
            probe = subprocess.run(["fuser", str(lease)], capture_output=True)
            if probe.returncode != 1 or probe.stderr.strip():
                raise ValueError("lease is open or could not be inspected")
            lease_id = identity(lock(stack, lease))
        elif entries:
            raise ValueError("unexpected registration contents")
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
