"""Exercise the deployment driver's session helpers with temporary state and owned children."""
from contextlib import ExitStack
import fcntl
import json
import os
import pty
import select
import signal
import termios
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest


DRIVER = Path(__file__).with_name("jhw-deploy.sh").read_text()
HELPER = DRIVER.split("read -r -d '' HELPER <<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
STALE_FUNCTION = "find_interrupted() {" + DRIVER.split("find_interrupted() {", 1)[1].split("\n}", 1)[0] + "\n}"
SHOW_BOARDS = "show_boards() {" + DRIVER.split("\nshow_boards() {", 1)[1].split("\n}", 1)[0] + "\n}"
CONSUMER_STEP = "consumer_step() {" + DRIVER.split("\nconsumer_step() {", 1)[1].split("\n}", 1)[0] + "\n}"
INSPECT_FUNCTION = "inspect_v2() {" + DRIVER.split("inspect_v2() {", 1)[1].split("\n}", 1)[0] + "\n}"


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

    @staticmethod
    def start_time(child):
        return Path(f"/proc/{child.pid}/stat").read_text().rsplit(")", 1)[1].split()[19]

    def collect(self, rows=""):
        rows = self.helper("collect", rows=rows)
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
        rows = self.helper("collect",
                           rows=f"{child.pid}\tmanaged\t{start}\n")
        self.assertEqual(rows.splitlines(), [f"{child.pid}\t{start}\tmanaged"])

    def test_identity_change(self):
        child = self.child()
        start = int(Path(f"/proc/{child.pid}/stat").read_text().rsplit(")", 1)[1].split()[19])
        row = f"{child.pid}\t{start}\tmanaged\n"
        stale = f"{child.pid}\t{start + 1}\tmanaged\n"
        self.assertEqual(self.helper("alive", rows=row), row)
        self.assertEqual(self.helper("alive", rows=stale), "")
        command = self.observer(f"{child.pid}\tmanaged\t{start}\n")
        result = subprocess.run(command, input=stale, text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 5, result.stderr)
        self.assertIsNone(child.poll())

    def observer(self, observations):
        script = "import fs from 'node:fs'; process.stdout.write(fs.readFileSync(process.argv[1] + '/observations'));"
        (self.checkout / "observations").write_text(observations)
        return [sys.executable, "-c", HELPER, "signal", "TERM", str(self.checkout), script]

    def signal_with_approval(self, command, rows, on_prompt=None):
        # Only the children owned by this test may appear in either observation.
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        def terminal():
            os.setsid()
            fcntl.ioctl(2, termios.TIOCSCTTY, 0)
        try:
            with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=slave,
                                  preexec_fn=terminal) as runner:
                try:
                    runner.stdin.write(rows.encode())
                    runner.stdin.close()
                    prompt = b""
                    deadline = time.monotonic() + 10
                    while b"[y/N]" not in prompt:
                        ready, _, _ = select.select([master], [], [], max(0, deadline - time.monotonic()))
                        self.assertTrue(ready, "signal approval prompt timed out")
                        prompt += os.read(master, 2048)
                    if on_prompt:
                        on_prompt()
                    os.write(master, b"y\n")
                    return runner.wait(timeout=10)
                finally:
                    if runner.poll() is None:
                        runner.kill()
        finally:
            os.close(slave)

    def stop_prompt(self, child, state, check_only="0", config=None):
        """Runs the real consumer step up to the approval, which is declined, and returns what the operator sees."""
        script = "\n".join((SHOW_BOARDS, CONSUMER_STEP, """
helper() { if [ "$1" = signal ]; then cat >/dev/null; echo "[approval]"; return 3; fi; "$PYTHON" -c "$HELPER" "$@"; }
installer_consumers() { printf '%s\\n' "$ROW"; }
header() { :; }
show() { printf '%s\\n' "$1"; }
stop() { echo "$1"; exit "$2"; }
consumer_step"""))
        directory = self.checkout / "state"
        directory.mkdir(exist_ok=True)
        (directory / "boards.yaml").unlink(missing_ok=True)
        if state is not None:
            (directory / "boards.yaml").write_text(state if isinstance(state, str) else json.dumps({"version": 1, "boards": state}))
        environment = {**os.environ, "HOME": str(self.checkout / "home"), "HELPER": HELPER, "PYTHON": sys.executable,
                       "CHECK_ONLY": check_only, "TZ": "Asia/Seoul", "JHW_CONTROL_STATE_DIR": str(directory),
                       "ROW": f"{child.pid}\tmanaged\t{self.start_time(child)}"}
        if config is not None:
            del environment["JHW_CONTROL_STATE_DIR"]
            file = self.checkout / "home/.config/jhw-control/control.env"
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(config.format(state=directory))
        run = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=20, start_new_session=True, env=environment)
        self.assertEqual(run.returncode, 0 if check_only == "1" else 3, run.stderr)
        self.assertIsNone(child.poll())
        return run.stdout

    def holder(self, child, **changes):
        return {"pid": child.pid, "pid_start_time": self.start_time(child),
                "boot_id": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                "purpose": "overnight soak", "granted_until": "2026-12-30T04:14:43.034Z", **changes}

    def test_held_boards_are_shown_before_the_approval(self):
        child = self.child()
        held = {"wlan": {"holders": [self.holder(child)]}, "pim": {"holders": []}}
        for check_only in ("0", "1"):
            shown = self.stop_prompt(child, held, check_only)
            self.assertIn("보드 wlan: overnight soak (예약 12-30 13:14까지)", shown)
            self.assertIn(f"⚠ 종료 대상입니다(PID {child.pid})", shown)
            self.assertNotIn("보드 pim", shown)
            if check_only == "0":
                self.assertLess(shown.index("⚠"), shown.index("[approval]"))

    def test_only_the_recorded_process_is_called_a_target(self):
        child, other, ended = self.child(), self.child(), self.child()
        start, finished = self.start_time(child), "이미 끝났고 예약 기록만 남아 있습니다"
        gone = {"pid": ended.pid, "pid_start_time": self.start_time(ended)}
        ended.terminate()
        ended.wait()
        for case, changes, expected in (
                ("pid-reused", {"pid_start_time": str(int(start) + 1)}, finished),
                ("older-boot", {"boot_id": "older-boot"}, finished), ("ended", gone, finished),
                ("not-listed", {"pid": other.pid, "pid_start_time": self.start_time(other)}, "종료 대상에는 없습니다")):
            with self.subTest(case=case):
                holder = self.holder(child, **changes)
                shown = self.stop_prompt(child, {"wlan": {"holders": [holder]}})
                self.assertIn(expected, shown)
                self.assertIn(f"(PID {holder['pid']})", shown)
                self.assertNotIn("⚠", shown)
        untracked = self.holder(child, pid=None, pid_start_time=None, boot_id=None, purpose="night\x1b[2Jrun\nnext")
        shown = self.stop_prompt(child, {"pim": {"holders": [untracked]}})
        self.assertIn("보드 pim: night?[2Jrun?next", shown)
        self.assertIn("프로세스가 적혀 있지 않습니다", shown)
        self.assertNotIn("⚠", shown)

    def test_board_records_are_read_where_the_board_commands_keep_them(self):
        child = self.child()
        held, unknown = {"wlan": {"holders": [self.holder(child)]}}, "보드 예약을 확인하지 못했습니다"
        for config, expected in (("JHW_BUILD_HOST=fixture\nJHW_CONTROL_STATE_DIR={state}\n", "보드 wlan: overnight soak"),
                                 ("# JHW_CONTROL_STATE_DIR=/old\r\nexport JHW_CONTROL_STATE_DIR={state}\r\n", "보드 wlan: overnight soak"),
                                 ("JHW_BUILD_HOST=fixture\n", unknown), ("JHW_CONTROL_STATE_DIR=relative\n", unknown),
                                 ("JHW_CONTROL_STATE_DIR={state}\nJHW_CONTROL_STATE_DIR=/other\n", unknown)):
            with self.subTest(config=config):
                self.assertIn(expected, self.stop_prompt(child, held, config=config))
        (self.checkout / "home/.config/jhw-control/control.env").unlink()
        default = self.checkout / "home/.local/state/jhw-control/boards.yaml"
        environment = {key: value for key, value in os.environ.items() if key != "JHW_CONTROL_STATE_DIR"}
        shown = subprocess.run([sys.executable, "-c", HELPER, "boards"], input="", capture_output=True, text=True, check=True,
                               env={**environment, "HOME": str(self.checkout / "home")}).stdout
        self.assertEqual(shown, f"  보드 예약 파일이 없습니다: {default}\n")

    def test_missing_board_records_do_not_stop_the_deployment(self):
        child = self.child()
        for state, expected in (({"wlan": {"holders": []}}, "잡혀 있는 보드가 없습니다"), (None, "보드 예약 파일이 없습니다"),
                                ("{broken", "보드 예약을 확인하지 못했습니다"), ({"wlan": {}}, "보드 예약을 확인하지 못했습니다")):
            with self.subTest(state=state):
                shown = self.stop_prompt(child, state)
                self.assertIn(expected, shown)
                self.assertIn("[approval]", shown)

    def test_owner_record_is_diagnostic_only(self):
        child = self.child()
        start = self.start_time(child)
        record = self.group / ("i-" + "1" * 32) / "manifest.json"
        record.parent.mkdir()
        for contents in ('{"owner":', json.dumps({"owner": {"pid": child.pid, "uid": os.getuid(),
                                                           "bootId": "older-boot", "startTime": start}})):
            record.write_text(contents)
            self.assertNotIn(child.pid, self.collect())
        owner = f"owner\t{child.pid}\t{start}\n"
        self.assertEqual(self.collect(owner)[child.pid], "owner-info")
        command = self.observer(owner)
        for category in ("owner-info", "managed", "lease"):
            result = subprocess.run(command, input=f"{child.pid}\t{start}\t{category}\n",
                                    text=True, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 5, result.stderr)
            self.assertIsNone(child.poll())

    def test_open_session_lease(self):
        lease = self.sessions / ("s-" + "2" * 32) / "lease"
        lease.parent.mkdir()
        lease.touch()
        child = self.child(lease)
        info = lease.stat()
        evidence = f"lease\t{info.st_dev}\t{info.st_ino}\t{lease}\n"
        self.assertEqual(self.collect(evidence)[child.pid], "lease")
        self.assertNotIn(child.pid, self.collect(evidence.replace(str(lease), str(lease) + ".old")))
        rows = f"{child.pid}\t{self.start_time(child)}\tlease\n"
        result = self.signal_with_approval(self.observer(evidence), rows)
        self.assertEqual(result, 0)
        self.assertEqual(child.wait(timeout=5), -signal.SIGTERM)

    def test_lost_evidence_after_approval_preserves_child(self):
        child = self.child()
        start = self.start_time(child)
        current = f"{child.pid}\tmanaged\t{start}\n"
        rows = f"{child.pid}\t{start}\tmanaged\n"
        command = self.observer(current)
        def withdraw():
            (self.checkout / "observations").write_text("")
        self.assertEqual(self.signal_with_approval(command, rows, withdraw), 5)
        self.assertIsNone(child.poll())

    def test_observer_uses_only_confirmed_runtime_records(self):
        scripts = self.checkout / "scripts"
        (scripts / "runtime-safety.mjs").write_text("""
export function inspectSessionConsumers(_, verify) {
  verify({pid: 101, startTime: '10', category: 'managed'});
  verify({pid: 102, startTime: '20', category: 'legacy'});
  return {counts: {managed: 1, legacy: 0}};
}
""")
        (scripts / "runtime-store.mjs").write_text("""
export function inspectSessionBindingsV2() {
  return [{live: true, kind: 'session', id: 's-123', owner: {pid: 103, startTime: '30'},
           lease: {dev: '1', ino: '2'}}];
}
""")
        source = DRIVER.split("read -r -d '' INSTALLER_JS <<'JS'\n", 1)[1].split("\nJS\n", 1)[0]
        output = subprocess.check_output(["node", "--input-type=module", "-e", source, self.checkout], text=True)
        self.assertEqual(output.splitlines(), ["101\tmanaged\t10",
                         f"lease\t1\t2\t{self.sessions}/s-123/lease", "owner\t103\t30"])

    def test_quarantine_candidates(self):
        def creating(index):
            directory = self.sessions / (".creating.s-" + str(index) * 32)
            directory.mkdir(mode=0o700)  # deploy-quarantine.py refuses a group-writable record
            (directory / "lease").touch(mode=0o600)
            return directory

        stale, active, complete, extra, recent = map(creating, range(1, 6))
        holder = self.child(active / "lease")
        (complete / "manifest.json").touch()
        (extra / "extra").touch()
        old = time.time() - 1200
        for directory in (stale, active, complete, extra):
            os.utime(directory, (old, old))
        rows = {rel: (state, detail) for state, rel, detail in (row.split(" ", 2) for row in self.candidates())}
        self.assertEqual({rel.rsplit("-", 1)[1][0]: state for rel, (state, _) in rows.items()},
                         {"1": "ok", "2": "no", "4": "no", "5": "no"})  # 3 has a manifest, so the scan judges it
        for directory, reason in ((active, f"사용 중인 프로세스가 있음: {holder.pid}"), (extra, "예상하지 못한 파일이 있음"),
                                  (recent, "생긴 지 10분이 지나지 않음")):
            self.assertIn(reason, rows["sessions/" + directory.name][1])

    def test_interrupted_retirement_candidates(self):
        def retired(index, *files):
            directory = self.sessions / (".retired.s-" + str(index) * 32 + "." + "f" * 32)
            directory.mkdir(mode=0o700)
            for name in files:
                (directory / name).touch(mode=0o600)
            os.utime(directory, (time.time() - 1200,) * 2)
            return directory

        retired(1)
        retired(2, "lease")
        retired(3, "lease", "manifest.json")  # still complete, so the scan judges it
        self.child(retired(4, "lease") / "lease")
        os.utime(retired(5))
        self.assertEqual([(row.split()[0], row.split()[1].split("-")[1][0]) for row in self.candidates()],
                         [("ok", "1"), ("ok", "2"), ("no", "4"), ("no", "5")])

    def candidates(self, **env):
        return subprocess.check_output(
            ["bash", "-c", STALE_FUNCTION + "\nfind_interrupted"],
            env={**os.environ, "A": str(self.checkout), **env}, text=True,
        ).splitlines()

    def interrupted_session(self):
        record = self.sessions / (".creating.s-" + "c" * 32)
        record.mkdir(mode=0o700)
        (record / "lease").touch(mode=0o600)
        os.utime(record, (time.time() - 1200,) * 2)
        return record

    def test_quarantine_waits_for_a_call_that_holds_the_index(self):
        record = self.interrupted_session()
        with self.index.open() as index:
            fcntl.flock(index, fcntl.LOCK_EX)
            release = threading.Timer(0.6, fcntl.flock, (index, fcntl.LOCK_UN))
            release.start()
            rows = self.candidates()
            release.join()
        self.assertEqual([row.split()[:2] for row in rows], [["ok", "sessions/" + record.name]])

    def test_quarantine_never_holds_the_index_longer_than_a_call_waits(self):
        # A new call gives up after BIND_INDEX_WAIT_NS (1.5 s), so a stuck fuser must not keep the index.
        record = self.interrupted_session()
        tools = self.checkout / "bin"
        tools.mkdir()
        (tools / "fuser").write_text(f"#!/bin/sh\ntouch '{self.checkout}/started'\nexec sleep 20\n")
        (tools / "fuser").chmod(0o755)
        with subprocess.Popen(["bash", "-c", STALE_FUNCTION + "\nfind_interrupted"], text=True, stdout=subprocess.PIPE,
                              env={**os.environ, "A": str(self.checkout), "PATH": f"{tools}:{os.environ['PATH']}"}) as search:
            while not (self.checkout / "started").exists():
                self.assertIsNone(search.poll())
                time.sleep(0.005)
            begun = time.monotonic()
            with self.index.open() as index:
                fcntl.flock(index, fcntl.LOCK_EX)
            self.assertLess(time.monotonic() - begun, 1.5)
            self.assertIn("lease를 확인하지 못함", search.communicate()[0])
        self.assertTrue(record.exists())

    def test_session_check_yields_the_index_only_while_sessions_stay_open(self):
        (self.checkout / "scripts/runtime-store.mjs").write_text(
            "export const inspectSessionBindingsV2 = ({yieldIndex}) =>"
            " yieldIndex ? [{kind: 'invocation', parentBinding: null}] : [];\n")
        for mode, expected in (("compatible", "OK 1"), ("stopped", "OK 0")):
            output = subprocess.check_output(["bash", "-c", INSPECT_FUNCTION + "\ninspect_v2"], text=True,
                                             env={**os.environ, "A": str(self.checkout), "MODE": mode})
            self.assertEqual(output.strip(), expected)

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

    def test_interrupted_driver_restores_services_and_keeps_its_verdict(self):
        # The driver's own output wiring, traps, prompt and restore run; only the steps between them are left out.
        output = "exec > >(tee" + DRIVER.split("exec > >(tee", 1)[1].split("\n\n# ---- Python helper", 1)[0]
        ask = "ask() {" + DRIVER.split("\nask() {", 1)[1].split("\n", 1)[0]
        restore = "say() {" + DRIVER.split("\nsay() {", 1)[1].split("\ntrap restore EXIT\n", 1)[0]
        script = "\n".join(('set -u -o pipefail; LOG="$HOME/log"; TMP=$(mktemp -d); exec {log_fd}>>"$LOG"', output, ask,
                            restore, "trap restore EXIT", "MEM_STOPPED=1 MEMWORKER=fixture", "ask continue"))
        worker = self.checkout / ".bun/bin/bun"
        worker.parent.mkdir(parents=True)
        worker.write_text('#!/bin/sh\nsleep 1\ntouch "$HOME/restored"\n')
        worker.chmod(0o755)
        restored, log = self.checkout / "restored", self.checkout / "log"
        def terminal():
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)
        for case, expected in (("ctrl-c", 130), ("closed", 129)):
            with self.subTest(case=case):
                restored.unlink(missing_ok=True)
                log.unlink(missing_ok=True)
                master, slave = pty.openpty()
                with subprocess.Popen(["bash", "-c", script], stdin=slave, stdout=slave, stderr=slave, preexec_fn=terminal,
                                      env={**os.environ, "HOME": str(self.checkout)}) as runner:
                    os.close(slave)
                    screen = b""
                    while b"[y/N]" not in screen:
                        self.assertTrue(select.select([master], [], [], 10)[0], "prompt timed out")
                        screen += os.read(master, 2048)
                    if case == "ctrl-c":
                        os.write(master, b"\x03")
                    else:
                        os.close(master)
                    try:
                        self.assertEqual(runner.wait(timeout=20), expected)
                    finally:
                        runner.kill()
                if case == "ctrl-c":
                    try:
                        while chunk := os.read(master, 2048):
                            screen += chunk
                    except OSError:  # every writer has closed the terminal
                        pass
                    os.close(master)
                    self.assertIn("=== 배포 안 함", screen.decode())
                self.assertTrue(restored.exists())
                self.assertIn("=== 배포 안 함", log.read_text())

    def test_quarantine_approval(self):
        root = self.sessions.parent
        dest = self.checkout / "evidence"
        dest.mkdir(mode=0o700)
        for number, case in enumerate(("unchanged", "replaced", "lease-open", "manifest", "index-held", "invocation",
                                       "retired", "retired-empty")):
            with self.subTest(case=case), ExitStack() as stack:
                if case == "invocation":
                    group = "b-" + "1" * 64
                    parent = self.invocations / group
                    parent.mkdir()
                    indexes = root / "invocation-index"
                    indexes.mkdir()
                    (indexes / (group + ".lock")).touch(mode=0o600)
                    record = parent / (".creating.i-" + "1" * 32)
                elif case.startswith("retired"):
                    record = self.sessions / (".retired.s-" + str(number) * 32 + "." + "f" * 32)
                else:
                    record = self.sessions / (".creating.s-" + str(number) * 32)
                record.mkdir(mode=0o700)
                lease = record / "lease"
                if case != "retired-empty":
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
                if case in ("unchanged", "invocation", "retired", "retired-empty"):
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual([item.name for item in moved.iterdir()], [] if case == "retired-empty" else ["lease"])
                    self.assertFalse(record.exists())
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertTrue(record.exists())
                    self.assertFalse(moved.exists())


if __name__ == "__main__":
    unittest.main()
