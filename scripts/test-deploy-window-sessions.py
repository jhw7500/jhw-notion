"""Exercise the deployment driver's session helpers with temporary state and owned children."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest


DRIVER = Path(__file__).with_name("jhw-deploy.sh").read_text()
HELPER = DRIVER.split("read -r -d '' HELPER <<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
STALE_FUNCTION = "find_stale_creating() {" + DRIVER.split("find_stale_creating() {", 1)[1].split("\n}", 1)[0] + "\n}"


class DeploymentSessions(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.checkout = Path(temp.name)
        namespace = self.checkout / ".jhw-runtime/v2"
        self.sessions = namespace / "sessions"
        self.invocations = namespace / "invocations"
        self.group = self.invocations / "b-test"
        self.sessions.mkdir(parents=True)
        self.group.mkdir(parents=True)
        self.index = namespace / "session-index.lock"
        self.index.touch(mode=0o600)
        scripts = self.checkout / "scripts"
        scripts.mkdir()
        self.quarantine = scripts / "deploy-quarantine.py"
        self.quarantine.symlink_to(Path(__file__).resolve().with_name(self.quarantine.name))

    def child(self, lease=None):
        # The parent owns the child handle until cleanup, so its PID cannot be reused.
        with open(lease or os.devnull, "rb") as stream:
            child = subprocess.Popen(["sleep", "120"], stdin=stream, start_new_session=True)
        self.addCleanup(child.wait)
        self.addCleanup(child.terminate)
        return child

    def helper(self, *args, rows=""):
        return subprocess.run(
            [sys.executable, "-c", HELPER, *args], input=rows, text=True,
            stdout=subprocess.PIPE, check=True,
        ).stdout

    def collect(self):
        rows = self.helper("collect", self.invocations, self.sessions)
        return {int(pid): category for pid, _, category, *_ in
                (row.split("\t") for row in rows.splitlines())}

    def test_private_deployment_logs(self):
        home = self.checkout / "home"
        home.mkdir()
        logs = home / "jhw-deploy-logs"
        logs.mkdir()
        logs.chmod(0o755)
        driver = Path(__file__).resolve().with_name("jhw-deploy.sh")
        for _ in range(2):
            run = subprocess.run(
                ["bash", driver, "--checkout", self.checkout], capture_output=True, text=True,
                env={**os.environ, "HOME": str(home), "CHECK_ONLY": "1"}, umask=0,
            )
            self.assertEqual(run.returncode, 2, run.stderr)
        self.assertEqual(stat.S_IMODE(logs.stat().st_mode), 0o700)
        files = list(logs.iterdir())
        self.assertEqual(len(files), 2)
        for file in files:
            info = file.lstat()
            self.assertTrue(stat.S_ISREG(info.st_mode))
            self.assertEqual((info.st_uid, info.st_nlink, stat.S_IMODE(info.st_mode)),
                             (os.getuid(), 1, 0o600))
            self.assertIn("=== 배포 안 함", file.read_text())

    def test_consumer_output_contains_only_identity_and_category(self):
        child = self.child()
        start = Path(f"/proc/{child.pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
        rows = self.helper("collect", self.invocations, self.sessions,
                           rows=f"{child.pid}\tmanaged\t{start}\n")
        self.assertEqual(rows.splitlines(), [f"{child.pid}\t{start}\tmanaged"])

    def test_identity_change(self):
        child = self.child()
        start = int(Path(f"/proc/{child.pid}/stat").read_text().rsplit(")", 1)[1].split()[19])
        row = f"{child.pid}\t{start}\tmanaged\n"
        stale = f"{child.pid}\t{start + 1}\tmanaged\n"
        self.assertEqual(self.helper("alive", rows=row), row)
        self.assertEqual(self.helper("alive", rows=stale), "")
        self.assertEqual(self.helper("kill", "TERM", rows=stale), "")
        self.assertIsNone(child.poll())

    def test_registration_rescan(self):
        child = self.child()
        record = self.group / ("i-" + "1" * 32) / "manifest.json"
        record.parent.mkdir()
        start = int(Path(f"/proc/{child.pid}/stat").read_text().rsplit(")", 1)[1].split()[19])
        owner = dict(pid=child.pid, uid=os.getuid(), startTime=str(start + 1))
        record.write_text(json.dumps({"owner": owner}))
        self.assertNotIn(child.pid, self.collect())
        owner["startTime"] = str(start)
        record.write_text(json.dumps({"owner": owner}))
        self.assertEqual(self.collect().get(child.pid), "v2-owner")

    def test_open_session_lease(self):
        directory = self.sessions / ("s-" + "2" * 32)
        directory.mkdir()
        lease = directory / "lease"
        lease.touch()
        child = self.child(lease)
        self.assertEqual(self.collect().get(child.pid), "lease")

    def test_quarantine_candidates(self):
        def creating(index):
            directory = self.sessions / (".creating.s-" + str(index) * 32)
            directory.mkdir()
            (directory / "lease").touch(mode=0o600)
            return directory

        stale, active, complete, extra, recent = map(creating, range(1, 6))
        self.child(active / "lease")
        (complete / "manifest.json").touch()
        (extra / "extra").touch()
        old = time.time() - 1200
        for directory in (stale, active, complete, extra):
            os.utime(directory, (old, old))
        output = subprocess.check_output(
            ["bash", "-c", STALE_FUNCTION + "\nfind_stale_creating"],
            env={**os.environ, "A": str(self.checkout)}, text=True,
        )
        self.assertEqual([row.split()[0] for row in output.splitlines()], ["sessions/" + stale.name])

    def test_driver_stops_when_approval_is_stale(self):
        record = self.sessions / (".creating.s-" + "b" * 32)
        record.mkdir(mode=0o700)
        (record / "lease").touch(mode=0o600)
        old = time.time() - 1200
        os.utime(record, (old, old))
        step = "session_step() {" + DRIVER.split("session_step() {", 1)[1].split("\n}", 1)[0] + "\n}"
        script = STALE_FUNCTION + "\n" + step + """
inspect_v2() { echo "ERR DEPLOY_SESSION_INVALID"; }
ask() { touch "$RECORD/manifest.json"; }
stop() { echo "$1"; exit "$2"; }
session_step
"""
        dest = self.checkout / "evidence"
        result = subprocess.run(
            ["bash", "-c", script], capture_output=True, text=True,
            env={**os.environ, "A": str(self.checkout), "RECORD": str(record),
                 "QDIR": str(dest / "trial"), "CHECK_ONLY": "0"},
        )
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn("격리를 중단했습니다", result.stdout)
        self.assertTrue((record / "manifest.json").exists())
        self.assertFalse(list(dest.rglob(record.name)))

    def test_quarantine_approval(self):
        root = self.sessions.parent
        dest = self.checkout / "evidence"
        dest.mkdir(mode=0o700)
        for number, case in enumerate(("unchanged", "replaced", "lease-open", "manifest", "index-held", "invocation")):
            with self.subTest(case=case), ExitStack() as stack:
                if case == "invocation":
                    group = "b-" + "1" * 64
                    parent = self.invocations / group
                    parent.mkdir()
                    indexes = root / "invocation-index"
                    indexes.mkdir()
                    (indexes / (group + ".lock")).touch(mode=0o600)
                    record = parent / (".creating.i-" + "1" * 32)
                else:
                    record = self.sessions / (".creating.s-" + str(number) * 32)
                record.mkdir(mode=0o700)
                lease = record / "lease"
                lease.touch(mode=0o600)
                old = time.time() - 1200
                os.utime(record, (old, old))
                command = [sys.executable, self.quarantine, root, record.relative_to(root)]
                token = subprocess.check_output(command, text=True).strip()
                if case == "replaced":
                    record.rename(record.with_suffix(".previous"))
                    record.mkdir(mode=0o700)
                    lease.touch(mode=0o600)
                    os.utime(record, (old, old))
                elif case == "lease-open":
                    stack.enter_context(lease.open())
                elif case == "manifest":
                    (record / "manifest.json").touch()
                elif case == "index-held":
                    fd = stack.enter_context(self.index.open())
                    fcntl.flock(fd, fcntl.LOCK_EX)
                moved = dest / record.relative_to(root)
                result = subprocess.run(command + ["--move", token, dest], capture_output=True, text=True)
                if case in ("unchanged", "invocation"):
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue((moved / "lease").exists())
                    self.assertFalse(record.exists())
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertTrue(record.exists())
                    self.assertFalse(moved.exists())


if __name__ == "__main__":
    unittest.main()
