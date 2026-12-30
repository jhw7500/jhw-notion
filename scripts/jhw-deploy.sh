#!/usr/bin/env bash
# jhw-notion 고정 배포 스크립트. 배포마다 새로 쓰지 않는다: release·checkout·consumer·컨테이너를 실행할 때 찾는다.
# SSH로 연 일반 터미널에서 실행한다. Claude·Codex 세션 안에서는 거부한다(그 세션 자체가 consumer다).
#
#   ~/jhw-deploy.sh [옵션]
#     --to REF          checkout을 REF(예: origin/main)로 옮긴 뒤 배포한다(origin/<branch>면 fetch, detached, y/n)
#     --release ID      배포할 release(기본: checkout HEAD로 준비된 release, 없으면 y/n으로 --prepare)
#     기본 방식은 --status RELEASE_ID 결과로 자동 선택한다. compatible이면 세션을 유지한다.
#     --stopped         명시적 정지 배포(--activate 뒤 --refresh-bootstrap). 호환 전환이 거부되고 그 변경에
#                       정지 이행 경로가 있을 때만 쓴다(README 「배포」의 변경/상태 표)
#                       managed v1→v2 최초 이행(--migrate-codex-config 포함)은 이 스크립트 범위 밖이다
#     --checkout PATH   활성화 checkout(기본: ~/.claude/commands/jhw 링크에서 찾음)
#     --note TEXT       완료 줄 뒤에 붙일 안내(예: 이어 갈 세션의 resume 명령)
#   CHECK_ONLY=1 ~/jhw-deploy.sh ...   목록과 gate만 보여 주고 checkout·프로세스·컨테이너·release를 바꾸지 않는다
#
# 단계: 0 사전 확인(+checkout 이동·prepare) → 1 consumer 목록·y/n 종료 → 2 v2 세션 검사·끊긴 기록 격리
#       → 3 healthcheck 컨테이너 정지(y/n) → 4 status gate → 5 활성화(y/n)·검증. 호환 배포는 0 → 2 → 5만 한다.
# 끝나면 멈춘 서비스를 다시 시작하고, 마지막 줄(===)에 다른 세션을 재개해도 되는지 적는다.
# 반영한 함정은 Claude memory의 deploy-quiescence-traps.md·deploy-script-yn-terminate.md에 있다.
set -u -o pipefail

CHECKOUT="" RELEASE="" MODE=auto TO="" NOTE=""
need() { [ "$2" -ge 2 ] || { echo "$1 뒤에 값이 필요합니다. --help 참고"; exit 2; }; }
while (( $# )); do
  case "$1" in
    --to) need "$1" $#; TO="$2"; shift 2 ;;
    --release) need "$1" $#; RELEASE="$2"; shift 2 ;;
    --stopped) MODE=stopped; shift ;;
    --checkout) need "$1" $#; CHECKOUT="$2"; shift 2 ;;
    --note) need "$1" $#; NOTE="$2"; shift 2 ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;  # 맨 위 주석 블록
    *) echo "알 수 없는 인자: $1 (--help 참고)"; exit 2 ;;
  esac
done

CHECK_ONLY="${CHECK_ONLY:-0}"
CODEX="$HOME/.codex/packages/standalone/current/bin/codex"
# claude-mem은 자동 업데이트되므로 버전을 고정하지 않고 실행 중인 worker의 스크립트 경로를 찾는다.
MEMWORKER_PATTERN='claude-mem/[^/]+/scripts/worker-service\.cjs'
STAMP=$(date +%Y%m%d%H%M%S)
LOGDIR="$HOME/jhw-deploy-logs"
# 기존 0755 로그 디렉터리도 열린 디렉터리 자체의 소유자를 확인한 뒤 0700으로 전환한다.
LOG=$(python3 - "$LOGDIR" "$STAMP" <<'PYLOG'
import os, secrets, stat, sys
directory, stamp = sys.argv[1:]
try:
    os.mkdir(directory, 0o700)
except FileExistsError:
    pass
dfd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
if os.fstat(dfd).st_uid != os.getuid():
    sys.exit("로그 디렉터리 소유자가 일치하지 않습니다.")
os.fchmod(dfd, 0o700)
if stat.S_IMODE(os.fstat(dfd).st_mode) != 0o700:
    sys.exit("로그 디렉터리 권한을 확인할 수 없습니다.")
name = f"deploy-{stamp}-{secrets.token_hex(8)}.log"
fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dfd)
os.fchmod(fd, 0o600)
info = os.fstat(fd)
if not (stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
        and info.st_uid == os.getuid() and info.st_nlink == 1):
    sys.exit("로그 파일의 형식·권한을 확인할 수 없습니다.")
print(os.path.join(directory, name))
PYLOG
) || exit 1
exec {log_fd}>>"$LOG" || exit 1
QDIR="$HOME/jhw-deploy-quarantine/$STAMP"  # 등록하거나 지우다가 끊긴 기록을 지우지 않고 옮겨 두는 곳
TMP=$(mktemp -d) || exit 1
# tee -i: Ctrl-C에 tee가 같이 죽으면 restore의 출력이 끊긴 파이프에 막혀 재시작이 중간에 멈춘다.
exec > >(tee -ia "/proc/self/fd/$log_fd") 2>&1
TEE_PID=$!

DAEMON_STOPPED=0
MEM_STOPPED=0
MEMWORKER=""
STOPPED_CONTAINERS=()
MOVED_FROM=""
A=""
ACTIVATING=0   # 5단계 활성화를 시작했는지. 그 전에는 live를 바꾸는 명령이 없다.
VERDICT="=== 배포 안 함(스크립트가 활성화 전에 끝남): live는 이전 release 그대로이므로 다른 세션 재개 가능. 이 출력을 작업 세션에 붙여 주세요."
# 신호로 끝나도 EXIT trap(restore)이 돌게 한다.
trap 'exit 130' INT
trap 'exit 129' HUP
trap 'exit 143' TERM
trap 'exit 141' PIPE  # tee가 죽은 뒤 쓰기로 받는 SIGPIPE도 restore를 거쳐 끝나게

# ---- Python helper: 소비자·진단 목록 / pidfd 신호 / 생존 확인 -------------------------------
read -r -d '' HELPER <<'PY'
import glob, json, os, re, signal, subprocess, sys
from contextlib import ExitStack
from datetime import datetime

INSTALLER_CATEGORIES = {"tui", "app_server", "legacy", "managed"}
SIGNAL_CATEGORIES = INSTALLER_CATEGORIES | {"lease"}

def proc_stat(pid):
    try:
        with open(f"/proc/{pid}/stat") as stream:
            fields = stream.read().rsplit(")", 1)[1].split()
        return int(fields[1]), fields[19]
    except (OSError, IndexError, ValueError):
        return 0, None

def observations(lines):
    consumers, owners, leases = {}, {}, {}
    for line in lines.splitlines():
        fields = line.split("\t")
        if len(fields) == 4 and fields[0] == "lease":
            _, dev, ino, path = fields
            if dev.isdigit() and ino.isdigit() and os.path.isabs(path):
                leases[int(dev), int(ino)] = path
            continue
        if len(fields) != 3:
            continue
        key, value, start = fields
        if key == "owner" and value.isdigit() and start.isdigit():
            owners[int(value)] = (start, "owner-info")
        elif key.isdigit() and value in INSTALLER_CATEGORIES and start.isdigit():
            consumers[int(key)] = (start, value)
    if leases:
        for directory in glob.glob("/proc/[0-9]*"):
            pid = int(os.path.basename(directory))
            if pid in consumers:
                continue
            before = proc_stat(pid)[1]
            try:
                if before is None or os.stat(directory).st_uid != os.getuid():
                    continue
                for fd in os.listdir(directory + "/fd"):
                    try:
                        descriptor = f"{directory}/fd/{fd}"
                        st = os.stat(descriptor)
                        expected = leases.get((st.st_dev, st.st_ino))
                        if expected is None or os.readlink(descriptor) != expected:
                            continue
                    except OSError:
                        continue
                    consumers[pid] = (before, "lease")
                    break
            except OSError:
                continue

    ancestors, pid = set(), os.getpid()
    while pid > 1 and pid not in ancestors:
        ancestors.add(pid)
        pid = proc_stat(pid)[0]
    result = {}
    owners.update(consumers)
    for pid, (start, category) in owners.items():
        try:
            if pid <= 1 or os.stat(f"/proc/{pid}").st_uid != os.getuid() or proc_stat(pid)[1] != start:
                continue
            if pid in ancestors:
                category = "ancestor:" + category
            elif os.getpgid(pid) == os.getpgrp():
                continue
            result[pid] = (start, category)
        except OSError:
            continue
    return result

def signal_window(sig, repo, observer, rows):
    def current():
        data = subprocess.run(["node", "--input-type=module", "-e", observer, repo],
                              capture_output=True, text=True, check=True)
        return observations(data.stdout)

    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        sys.exit("이 호스트에서는 pidfd 종료 확인을 지원하지 않습니다.")
    with ExitStack() as stack:
        pinned = {}
        for pid, start, category in rows:
            if category not in SIGNAL_CATEGORIES or pid <= 1:
                continue
            try:
                fd = os.pidfd_open(pid)
            except ProcessLookupError:
                continue
            stack.callback(os.close, fd)
            if proc_stat(pid)[1] == start:
                pinned[pid] = (fd, start, category)
        seen = current()
        approved = {pid: row for pid, row in pinned.items() if seen.get(pid) == row[1:]}
        if not approved or len(approved) != len(rows):
            return 5
        print(f"  {sig.name} 승인 대상 (PID / 종류):", flush=True)
        for pid, (_, _, category) in approved.items():
            print(f"  {pid}  {category}", flush=True)
        with open("/dev/tty", "r") as tty:
            print(f"위 {len(approved)}개 프로세스에 {sig.name} 신호를 보낼까요? [y/N] ", file=sys.stderr, end="", flush=True)
            if tty.readline().strip().lower() not in ("y", "yes"):
                return 3
        seen = current()
        if any(seen.get(pid) != row[1:] for pid, row in approved.items()):
            return 5
        for pid, (fd, _, _) in approved.items():
            try:
                signal.pidfd_send_signal(fd, sig)
                print(f"  {sig.name} -> {pid}")
            except ProcessLookupError:
                continue
        return 0

def board_state():
    # 보드 명령과 같은 폴더를 본다: 환경 변수, control.env의 좌표, 기본 위치 순서. 값이 하나로 정해지지 않으면 실패한다.
    home, directory = os.environ["HOME"], os.environ.get("JHW_CONTROL_STATE_DIR")
    if not directory:
        try:
            with open(home + "/.config/jhw-control/control.env", encoding="utf-8") as stream:
                [directory] = re.findall(r"^[ \t]*(?:export[ \t]+)?JHW_CONTROL_STATE_DIR[ \t]*=(.*)$", stream.read(), re.M)
        except FileNotFoundError:
            directory = home + "/.local/state/jhw-control"
    if not os.path.isabs(directory):
        raise ValueError("state directory")
    return directory + "/boards.yaml"

def board_lines(path, rows):
    # 예약 파일은 읽기만 한다. jhw-control이 이름 바꾸기로 통째로 갈아 끼우므로 잠그지 않아도 된다.
    try:
        with open(path, encoding="utf-8") as stream:
            boards = json.load(stream)["boards"]
    except FileNotFoundError:
        return [f"  보드 예약 파일이 없습니다: {path}"]
    with open("/proc/sys/kernel/random/boot_id") as stream:
        boot = stream.read().strip()
    targets = {(pid, start) for pid, start, _ in rows}
    lines = []
    for name, board in boards.items():
        for holder in board["holders"]:
            until = datetime.fromisoformat(holder["granted_until"].replace("Z", "+00:00")).astimezone()
            purpose = "".join(c if c.isprintable() else "?" for c in holder["purpose"])
            lines.append(f"  보드 {name}: {purpose} (예약 {until:%m-%d %H:%M}까지)")
            pid = holder["pid"]
            if pid is None:
                lines.append("    예약에 프로세스가 적혀 있지 않습니다. 시험을 돌리는 창이 닫히면 시험이 끊길 수 있습니다.")
            elif holder["boot_id"] != boot or proc_stat(pid)[1] != holder["pid_start_time"]:
                lines.append(f"    예약한 프로세스(PID {pid})는 이미 끝났고 예약 기록만 남아 있습니다.")
            elif (pid, holder["pid_start_time"]) in targets:
                lines.append(f"    ⚠ 종료 대상입니다(PID {pid}). 승인하면 시험이 중간에 끊기고 보드가 시험하던 상태로 남을 수 있습니다.")
            else:
                lines.append(f"    종료 대상에는 없습니다(PID {pid}).")
    return lines or ["  잡혀 있는 보드가 없습니다."]

mode = sys.argv[1]
data = sys.stdin.read()
if mode == "collect":
    for pid, (start, category) in sorted(observations(data).items()):
        print(f"{pid}\t{start}\t{category}")
else:
    rows = [(int(pid), start, category) for pid, start, category in
            (line.split("\t") for line in data.splitlines() if line) if pid.isdigit()]
    if mode == "alive":
        for pid, start, category in rows:
            if proc_stat(pid)[1] == start:
                print(f"{pid}\t{start}\t{category}")
    elif mode == "boards":
        print("\n".join(board_lines(board_state(), rows)))
    elif mode == "signal":
        sys.exit(signal_window({"TERM": signal.SIGTERM, "KILL": signal.SIGKILL}[sys.argv[2]],
                               sys.argv[3], sys.argv[4], rows))
    else:
        sys.exit("unknown helper operation")
PY

read -r -d '' INSTALLER_JS <<'JS'
const repo = process.argv[1];
const safety = await import(repo + '/scripts/runtime-safety.mjs');
const candidates = [];
// A callback fires before the final process identity checks. Only publish a
// category when every observed candidate in it passed those checks.
const inventory = safety.inspectSessionConsumers({repositoryRoot: repo}, ({pid, category, startTime}) => {
  candidates.push({pid, category, startTime});
  return false;
});
for (const [category, count] of Object.entries(inventory.counts)) {
  const group = candidates.filter(row => row.category === category);
  if (group.length !== count) continue;
  for (const {pid, startTime} of group) console.log([pid, category, startTime].join('\t'));
}
try {
  const store = await import(repo + '/scripts/runtime-store.mjs');
  for (const record of store.inspectSessionBindingsV2({repositoryRoot: repo})) {
    if (!record.live) continue;
    const namespace = record.kind === 'session' ? 'sessions' : 'invocations/' + record.bootstrapId;
    const lease = repo + '/.jhw-runtime/v2/' + namespace + '/' + record.id + '/lease';
    if (/[\t\r\n]/.test(lease)) throw new Error('invalid lease path');
    console.log(['lease', record.lease.dev, record.lease.ino, lease].join('\t'));
    console.log(['owner', record.owner.pid, record.owner.startTime].join('\t'));
  }
} catch {
  // An incomplete registration has no verified lease. session_step handles it.
  console.error('검증된 v2 lease 목록을 읽을 수 없습니다.');
}
JS

# 설치기는 판별하지 못한 프로세스의 수만 출력하고 PID는 출력하지 않는다. 운영자가 원인을 찾을 수 있게 여기서 같은
# 점검을 다섯 번 더 해, 계속 남아 있는 것과 잠깐 나타난 것을 나눠 보여 준다. 명령줄에는 비밀 값이 있을 수 있어 넣지 않는다.
read -r -d '' UNCLASSIFIED_JS <<'JS'
const {spawnSync} = await import('node:child_process');
const [repo, mode] = process.argv.slice(1);
const {inspectUnclassified} = await import(repo + '/scripts/runtime-safety.mjs');
if (typeof inspectUnclassified !== 'function') process.exit(3);
const SAMPLES = 5;
const LIMIT = 20;
const REASONS = {
  classification_unknown: '실행 형태를 판별할 수 없음',
  record_unreadable: '정보를 읽을 수 없음',
  identity_changed: '점검하는 동안 바뀜',
  process_vanished: '점검하는 동안 끝남',
};
// 세션을 연 채 하는 배포는 실행 중인 서버의 환경 변수도 읽는다. 같은 것을 읽게 하려면 판정 함수를 넘겨야 한다.
const verify = mode === 'compatible' ? () => false : undefined;
const seen = new Map();
let listChanged = 0;
let unreadable = 0;
for (let sample = 0; sample < SAMPLES; sample++) {
  if (sample) await new Promise(resolve => setTimeout(resolve, 200));
  for (const {pid, cause, stopsCompatible} of inspectUnclassified({repositoryRoot: repo}, verify)) {
    if (mode === 'compatible' && !stopsCompatible) continue;
    if (pid !== null) seen.set(pid, {cause, count: (seen.get(pid)?.count ?? 0) + 1});
    else if (cause === 'pid_set_changed') listChanged++;
    else unreadable++;
  }
}
const resident = [...seen].filter(([, row]) => row.count === SAMPLES);
const brief = seen.size - resident.length;
if (resident.length) {
  console.log(`  판별하지 못한 프로세스(0.2초 간격으로 ${SAMPLES}번 점검해 모두 남아 있음):`);
  const shown = resident.slice(0, LIMIT);
  for (const [pid, {cause}] of shown) {
    const ps = spawnSync('ps', ['-o', 'ppid=,etime=,comm=', '-p', String(pid)], {encoding: 'utf8'});
    const [, parent, elapsed, name] = /^\s*(\d+)\s+(\S+)\s+(.*?)\s*$/.exec(ps.stdout ?? '') ?? [];
    const program = name === undefined ? '이미 끝남' : `${name.replace(/\p{C}/gu, '?')}  부모 ${parent}  실행 시간 ${elapsed}`;
    console.log(`    ${pid}  ${program}  ${REASONS[cause] ?? '알 수 없음'}(${cause})`);
  }
  if (resident.length > LIMIT) console.log(`    그 밖에 ${resident.length - LIMIT}개`);
  console.log(`  명령줄은 로그에 남기지 않습니다. 직접 보려면: ps -ww -o pid,args -p ${shown.map(([pid]) => pid).join(',')}`);
  console.log('  끝내도 되는 프로세스인지 확인해 끝낸 뒤 다시 실행하세요.');
}
if (unreadable) console.log(`  프로세스 목록을 읽지 못한 점검 ${SAMPLES}번 중 ${unreadable}번`);
if (brief || listChanged) {
  console.log(`  잠깐 나타난 프로세스 ${brief}개, 목록이 바뀐 점검 ${SAMPLES}번 중 ${listChanged}번: 프로세스를 짧은 주기로 만드는 작업이 있으면 멈추고 다시 실행하세요.`);
}
if (!resident.length && !unreadable && !brief && !listChanged) {
  console.log('  지금은 판별하지 못한 프로세스가 없습니다. 다시 실행하고, 계속 거부되면 이 출력을 작업 세션에 붙여 주세요.');
}
JS

helper() { python3 -c "$HELPER" "$@"; }
installer_consumers() { node --input-type=module -e "$INSTALLER_JS" "$A"; }
show_unclassified() {
  node --input-type=module -e "$UNCLASSIFIED_JS" "$A" "$MODE" 2>/dev/null ||
    echo "  어느 프로세스인지 확인할 수 없습니다(이 release의 설치기에 목록 기능이 없거나 점검에 실패했습니다)."
}
# 종료 목록에는 PID와 종류만 나와 보드 시험인지 알 수 없다. 승인을 묻기 전에 잡혀 있는 보드를 따로 보여 준다.
show_boards() {
  echo "  --- 보드 예약"
  printf '%s\n' "$1" | helper boards 2>/dev/null ||
    echo "  보드 예약을 확인하지 못했습니다. 보드 시험이 도는지 직접 확인하세요."
}
show() { printf '%s\n' "$1" | awk -F'\t' '{printf "  %-8s %s\n", $1, $3}'; }
header() { printf '  %-8s %s\n' PID 종류; }
ask() { local a; read -r -p "$1 [y/N] " a </dev/tty || return 1; [[ "$a" == [yY] || "$a" == [yY][eE][sS] ]]; }
short() { local r=${1#r-}; printf '%s' "${r:0:7}"; }
stop() {
  echo "$1"
  VERDICT="=== 배포 안 함: live는 이전 release 그대로이므로 다른 세션 재개 가능."
  [ -z "$MOVED_FROM" ] || VERDICT+=" (checkout은 옮겨진 상태: 되돌리려면 git -C $A checkout --detach $MOVED_FROM)"
  exit "$2"
}
# 컨테이너를 만든 순서대로 하나씩 시작하고, healthcheck가 있으면 healthy가 될 때까지(최대 60초) 기다린다.
start_containers() {
  local c s failed=0
  for c in "$@"; do
    docker start "$c" >/dev/null 2>&1 || { say "  $c 시작 실패: docker start $c"; failed=1; continue; }
    for _ in $(seq 1 60); do
      s=$(docker inspect -f '{{if not .State.Running}}stopped{{else if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$c" 2>/dev/null) || s=unknown
      [ "$s" = starting ] || break
      sleep 1
    done
    say "  $c: ${s:-unknown}"
    [[ $s == healthy || $s == none ]] || failed=1
  done
  return "$failed"
}
# restore용 출력: 화면(tee)에 못 쓰면(SSH 끊김 등) 로그 파일에 직접 쓴다. tee 생존 여부가 아니라 쓰기 결과로 판단한다.
say() { printf '%s\n' "$*" 2>/dev/null || printf '%s\n' "$*" >&"$log_fd"; }
restore() {
  local rc=$? restore_failed=0
  # 정리 도중 신호나 끊긴 파이프로 멈추지 않게 한다. 신호를 무시('')하면 자식에게 상속되므로 빈 핸들러를 쓴다
  # (Ctrl-C는 기다리던 자식만 끊고 정리는 이어진다). SIGPIPE만 무시해 쓰기 실패가 셸을 죽이지 않게 한다.
  trap ':' INT TERM HUP
  trap '' PIPE
  local hold=0
  # 판정이 "상태 확인 필요"면 다시 띄우지 않는다: headless claude·healthcheck PID 변동이 복구를 방해한다.
  # (활성화 전에 끝나면 판정은 "배포 안 함"이므로 다시 띄운다.)
  if [[ "$VERDICT" == "=== 상태 확인 필요"* ]]; then hold=1; fi
  if (( ${#STOPPED_CONTAINERS[@]} )); then
    if (( hold )); then say "--- 컨테이너는 멈춘 채로 둡니다. 상태를 확인한 뒤: docker start ${STOPPED_CONTAINERS[*]}"
    else say "--- 멈췄던 컨테이너 다시 시작"; start_containers "${STOPPED_CONTAINERS[@]}" || restore_failed=1; fi
  fi
  if (( MEM_STOPPED )); then
    if (( hold )); then say "--- claude-mem worker는 멈춘 채로 둡니다. 상태를 확인한 뒤: $HOME/.bun/bin/bun $MEMWORKER start"
    else
      say "--- claude-mem worker 다시 시작"
      "$HOME/.bun/bin/bun" "$MEMWORKER" start >/dev/null 2>&1 || {
        restore_failed=1
        say "claude-mem worker 재시작 실패: $HOME/.bun/bin/bun $MEMWORKER start 를 직접 실행하세요."
      }
    fi
  fi
  if (( DAEMON_STOPPED )); then
    if (( hold )); then say "--- Codex daemon은 멈춘 채로 둡니다. 상태를 확인한 뒤: $CODEX app-server daemon start"
    else
      say "--- Codex app-server daemon 다시 시작"
      "$CODEX" app-server daemon start >/dev/null 2>&1 || {
        restore_failed=1
        say "Codex daemon 재시작 실패: $CODEX app-server daemon start 를 직접 실행하세요."
      }
    fi
  fi
  rm -rf "$TMP"
  say "log: $LOG"
  if (( restore_failed )); then
    say "=== 서비스 복원 실패: 위 복원 결과를 확인하고 작업 재개를 보류하세요."
    (( rc != 0 )) || rc=4
  else
    say "$VERDICT"
  fi
  # 이 셸과 함께 터미널이 닫히면(예: script -c) tee가 아직 쓰지 못한 줄은 화면과 로그에서 사라진다. 파이프를 닫고
  # tee가 끝나기를 기다린다. 화면이 멈췄거나 파이프를 쥔 자식이 남으면 끝나지 않으므로 5초까지만 기다린다.
  exec >/dev/null 2>&1
  for _ in {1..50}; do
    kill -0 "${TEE_PID:-}" 2>/dev/null || break
    sleep 0.1
  done
  exit "$rc"
}
trap restore EXIT

status_json() { ./install.sh --status; }
status_field() { status_json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get(sys.argv[1]) if d.get(sys.argv[1]) is not None else "")' "$1"; }
# 같은 커밋으로 준비된 dirty 아닌 release
clean_releases_for() {
  local d
  for d in .jhw-runtime/releases/r-"$1"-*; do
    [ -f "$d/manifest.json" ] || continue
    python3 -c 'import json,sys;sys.exit(0 if json.load(open(sys.argv[1])).get("dirty") is False else 1)' "$d/manifest.json" && basename "$d"
  done
}
# --activate-compatible·--prune이 쓰는 v2 세션 검사(읽기 전용)를 checkout 코드로 그대로 실행한다.
# 출력: "OK <살아 있는 unbound invocation 수>", "ERR <code>", 이 API가 없는 checkout이면 "SKIP"
# 호환 배포는 세션을 연 채 검사하므로, 새 호출이 등록할 수 있게 index 잠금을 중간중간 놓는다(yieldIndex).
inspect_v2() {
  node --input-type=module -e '
const s = await import(process.argv[1]);
if (typeof s.inspectSessionBindingsV2 !== "function") { console.log("SKIP"); process.exit(0); }
try { const r = s.inspectSessionBindingsV2({ repositoryRoot: process.argv[2], yieldIndex: process.argv[3] === "compatible" });
  console.log("OK", r.filter(x => x.kind === "invocation" && x.parentBinding === null).length); }
catch (e) { console.log("ERR", e.code || "unknown"); }' "$A/scripts/runtime-store.mjs" "$A" "$MODE" 2>/dev/null || echo "ERR node"
}
# 등록하다가 끊긴 .creating 항목과 지우다가 끊긴 .retired 항목(둘 다 manifest.json 없음)을 "ok <경로> <증거>"나
# "no <경로> <옮길 수 없는 이유>"로 출력한다. ok는 비었거나 lease만 있고, 10분 넘게 지났고, lease를 연 프로세스가 없는 항목이다.
find_interrupted() {
  local root="$A/.jhw-runtime/v2" d rel evidence
  for d in "$root"/{invocations/b-*,sessions}/.{creating,retired}.*; do
    [ -d "$d" ] && [ ! -e "$d/manifest.json" ] || continue
    rel=${d#"$root"/}
    if evidence=$(python3 "$A/scripts/deploy-quarantine.py" "$root" "$rel" 2>&1); then
      printf 'ok %s %s\n' "$rel" "$evidence"
    elif [ -d "$d" ]; then  # 그 사이 등록이 끝난 호출은 이 이름이 사라진다
      printf 'no %s %s\n' "$rel" "${evidence##*$'\n'}"
    fi
  done
}

# =================================================================================================
echo "=== 0. 사전 확인"
if [[ -n "${CLAUDECODE:-}${CODEX_THREAD_ID:-}" ]] && [ "$CHECK_ONLY" != 1 ]; then
  stop "Claude 세션 안에서는 실행하지 않습니다. SSH로 연 일반 터미널에서 실행하세요." 2
fi
if [ -z "$CHECKOUT" ]; then
  link=$(readlink -f "$HOME/.claude/commands/jhw" 2>/dev/null)
  case "$link" in
    */.jhw-runtime/*) CHECKOUT=${link%%/.jhw-runtime/*} ;;
    *) stop "활성화 checkout을 찾지 못했습니다(~/.claude/commands/jhw 링크가 .jhw-runtime을 가리키지 않음). --checkout PATH로 지정하세요." 2 ;;
  esac
fi
A=$CHECKOUT
cd "$A" || stop "활성화 checkout으로 이동하지 못했습니다: $A" 1
A=$(pwd -P)  # 심링크 경로로 받아도 링크 검사가 readlink -f 결과와 맞게
[ -d .jhw-runtime/releases ] && [ -x install.sh ] || stop "활성화 checkout이 아닙니다(.jhw-runtime/releases·install.sh 없음): $A" 2
umask 022
checkout_status=$(git status --porcelain) || stop "checkout 상태 조회 실패: $A" 1
[ -z "$checkout_status" ] || stop "checkout에 변경이 있습니다: $A" 1
read -r LIVE PENDING0 < <(status_json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("releaseId") or "-",d.get("recoveryPending"))')
if [ -z "$LIVE" ] || [ "$LIVE" = - ]; then
  echo "  --status에서 live release·recoveryPending을 읽지 못했습니다."
  VERDICT="=== 상태 확인 필요(--status를 읽지 못함): 다른 세션 재개를 보류하고 이 출력을 작업 세션에 붙여 주세요."
  exit 4
fi
echo "  checkout: ${A/#$HOME/~}"
if [ "$PENDING0" != 0 ]; then
  echo "  recoveryPending=$PENDING0: 이전 배포의 복구 기록이 남아 있습니다. README 「결과 코드」 표에 따라 먼저 복구합니다."
  VERDICT="=== 상태 확인 필요(recoveryPending=$PENDING0): 다른 세션 재개를 보류하고 이 출력을 작업 세션에 붙여 주세요."
  exit 4
fi

REV=$(git rev-parse HEAD)
if [ -n "$TO" ]; then
  # 저장소의 remote.origin.fetch에 원격에서 지워진 브랜치가 남아 있으면 전체 fetch가 실패하므로 그 브랜치만 가져온다.
  # CHECK_ONLY는 원격 추적 ref도 바꾸지 않는다(로컬 ref로만 본다).
  if [[ "$TO" =~ ^origin/[A-Za-z0-9._/-]+$ ]]; then
    if [ "$CHECK_ONLY" = 1 ]; then echo "  [CHECK_ONLY] fetch하지 않고 로컬 $TO 로 봅니다."
    else git fetch --quiet origin "+refs/heads/${TO#origin/}:refs/remotes/$TO" || stop "git fetch 실패: $TO" 1; fi
  fi
  target=$(git rev-parse --verify --quiet "$TO^{commit}") || stop "REF를 찾지 못했습니다: $TO" 2
  if [ "$MODE" = auto ] && [ -z "$RELEASE" ] && [[ "$LIVE" == r-"$target"-* ]]; then
    # 설치기 hotfix가 목표보다 앞서 있어도 같은 live를 확인하려고 checkout을 되돌리지 않는다.
    mapfile -t matches < <(clean_releases_for "$target")
    if (( ${#matches[@]} != 1 )) || [ "${matches[0]:-}" != "$LIVE" ]; then
      stop "목표 커밋의 단일 clean 후보를 특정할 수 없습니다. --release로 지정하세요." 2
    fi
    RELEASE=$LIVE
    target=$REV
  fi
  if [ "$target" = "$REV" ]; then
    echo "  사용할 설치기: $(git log -1 --format=%h HEAD)"
  elif [ "$CHECK_ONLY" = 1 ]; then
    stop "[CHECK_ONLY] 목표 checkout과 현재 설치기가 달라 사전 검증을 완료할 수 없습니다." 3
  else
    echo "  checkout HEAD: $(git log -1 --format='%h %s' HEAD)"
    echo "  옮길 곳:       $(git log -1 --format='%h %s' "$target")"
    echo "  live는 .jhw-runtime의 bootstrap·current를 쓰므로 checkout을 옮겨도 live는 바뀌지 않습니다."
    ask "checkout을 옮길까요(detached)?" || stop "옮기지 않았습니다." 3
    MOVED_FROM=$REV
    git checkout --quiet --detach "$target" || stop "checkout 이동 실패" 1
    REV=$(git rev-parse HEAD)
  fi
else
  om=$(git rev-parse --verify --quiet origin/main)
  [ -z "$om" ] || [ "$om" = "$REV" ] || echo "  참고: checkout HEAD($(git log -1 --format=%h HEAD))가 origin/main 로컬 ref($(git log -1 --format=%h "$om"), fetch 안 함)와 다릅니다. 최신 main을 배포하려면 --to origin/main"
fi

REL=""
if [ -n "$RELEASE" ]; then
  [[ "$RELEASE" =~ ^r-([a-f0-9]{40}|[a-f0-9]{64})-[a-f0-9]{64}$ ]] || stop "release ID 형식이 아닙니다: $RELEASE" 2
  [ -d ".jhw-runtime/releases/$RELEASE" ] || stop "준비된 release가 없습니다: $RELEASE" 2
  python3 -c 'import json,sys;sys.exit(0 if json.load(open(sys.argv[1])).get("dirty") is False else 1)' ".jhw-runtime/releases/$RELEASE/manifest.json" ||
    stop "dirty release는 배포하지 않습니다: $RELEASE" 2
  REL=$RELEASE
  rr=${REL#r-}; rr=${rr%-*}
  [ "$rr" = "$REV" ] || echo "  주의: release 커밋($(short "$REL"))이 checkout HEAD($(git log -1 --format=%h HEAD))와 다릅니다."
else
  mapfile -t CANDS < <(clean_releases_for "$REV")
  case ${#CANDS[@]} in
    1) REL=${CANDS[0]} ;;
    0)
      if [ "$CHECK_ONLY" = 1 ]; then
        echo "  [CHECK_ONLY] $(git log -1 --format=%h "$REV")로 준비된 release가 없습니다(실제 실행이면 --prepare를 묻습니다)."
      else
        echo "  $(git log -1 --format='%h %s' "$REV")로 준비된 release가 없습니다."
        ask "./install.sh --prepare 를 실행할까요(live는 바뀌지 않음, npm ci·build로 수 분)?" || stop "prepare하지 않았습니다." 3
        ./install.sh --prepare 2>&1 | tee "$TMP/prepare.out"; prc=${PIPESTATUS[0]}
        P=$(python3 - "$TMP/prepare.out" <<'PY'
import json, sys
d = None
for line in open(sys.argv[1], errors="replace"):
    line = line.strip()
    if line.startswith("{"):
        try: d = json.loads(line)
        except Exception: pass
d = d or {}
print(d.get("code", ""), d.get("releaseId", ""), d.get("dirty"))
PY
)
        read -r pcode prel pdirty <<<"$P"
        [ "$prc" -eq 0 ] && [ "$pcode" = DEPLOY_PREPARED ] || stop "prepare 실패(rc $prc, ${pcode:-code 없음})." 1
        [ "$pdirty" = False ] || stop "prepare 결과가 dirty입니다: $prel" 1
        rr=${prel#r-}; rr=${rr%-*}
        [ "$rr" = "$REV" ] || stop "prepare한 release 커밋이 HEAD와 다릅니다: $prel" 1
        REL=$prel
      fi ;;
    *)
      printf '  %s\n' "${CANDS[@]}"
      stop "같은 커밋으로 준비된 release가 ${#CANDS[@]}개입니다. --release ID 로 고르세요." 2 ;;
  esac
fi

[ -n "$REL" ] || stop "후보가 준비되어야 사전 검증을 완료할 수 있습니다." 3
echo "  후보 검증: $REL"
./install.sh --status "$REL" >"$TMP/candidate.json" || {
  cat "$TMP/candidate.json"
  VERDICT="=== 후보 조회 실패: 세션 종료 전에 설치기와 후보 상태를 확인하세요."
  exit 1
}
detected=$(python3 - "$LIVE" "$REL" "$TMP/candidate.json" <<'PYMODE'
import json, sys
with open(sys.argv[3]) as stream:
    status = json.load(stream)
candidate = status.get("candidate") or {}
mode = candidate.get("activationMode")
if (status.get("code") != "DEPLOY_STATUS" or status.get("releaseId") != sys.argv[1]
        or status.get("recoveryPending") != 0 or candidate.get("releaseId") != sys.argv[2]
        or mode not in ("compatible", "stopped")):
    sys.exit("후보·현재 release·복구 상태를 확인할 수 없습니다.")
if candidate.get("mcpContractVerified") is not True:
    sys.exit("설치기가 기존 MCP 도구 계약 검증을 확인하지 않았습니다. 설치기 버전을 확인하세요.")
print("host-wiring" if mode == "stopped" and candidate.get("hostWiringTransition") is True else mode)
PYMODE
) || { VERDICT="=== 상태 확인 필요: 후보 조회 결과를 다시 확인하세요."; exit 4; }
# This transition publishes a release pointer only. Keep private comparison
# evidence so both success and refusal can check the original HOME configuration.
host_wiring_evidence() {
  python3 - "$HOME" <<'PYWIRING'
import hashlib, json, os, stat, sys
from pathlib import Path
home = Path(sys.argv[1])
evidence = {}
def refuse(name):
    sys.exit(f"  확인할 수 없는 항목: ~/{name}")
for name in (".claude.json", ".claude/settings.json", ".codex/config.toml",
             ".codex/hooks.json", ".gemini/settings.json", ".config/opencode/opencode.json"):
    path = home / name
    try:
        fd = os.open(path, os.O_NOFOLLOW | os.O_RDONLY | os.O_NONBLOCK)
    except FileNotFoundError:
        evidence[name] = None
        continue
    except OSError:
        refuse(name)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > 4 * 1024 * 1024:
            refuse(name)
        evidence[name] = [info.st_mode, hashlib.sha256(stream.read(4 * 1024 * 1024 + 1)).hexdigest()]
name = ".local/bin/jhw-control-hook"
hook = home / name
if not hook.is_symlink() or not os.access(hook, os.X_OK):
    refuse(name)
evidence[name] = os.readlink(hook)
print(json.dumps(evidence, sort_keys=True))
PYWIRING
}
# 두 기준에서 달라진 항목의 이름만 출력한다. 설정 값과 해시는 출력하지 않는다.
host_wiring_changes() {
  python3 - "$1" "$2" <<'PYCHANGES'
import json, sys
before, after = (json.load(open(name)) for name in sys.argv[1:])
print(", ".join(f"~/{name}" for name in before if before[name] != after[name]))
PYCHANGES
}
HOST_TRANSITION=0
if [ "$detected" = host-wiring ]; then
  HOST_TRANSITION=1
  detected=stopped
  # 기준을 남길 수 없으면 세션을 끝내기 전에 멈춘다. 비교에 쓰는 기준은 활성화 직전에 다시 남긴다.
  host_wiring_evidence >"$TMP/wiring.initial" || stop "기존 설정 보존을 확인할 수 없습니다." 4
  echo "  host wiring 전환: 기존 연결과 설정을 유지합니다."
fi
[ "$MODE" != auto ] || MODE=$detected
echo "  live release:   $LIVE"
echo "  배포할 release: ${REL:-(없음)}"
echo "  방식:           $([ "$MODE" = stopped ] && echo '정지 배포(--activate → --refresh-bootstrap)' || echo '호환 배포(--activate-compatible)')"
SKIP_ACTIVATE=0
if [ -n "$REL" ] && [ "$REL" = "$LIVE" ]; then
  if [ "$MODE" = compatible ]; then  # recoveryPending 0은 위에서 확인했다
    VERDICT="=== 이미 live인 release입니다($(short "$REL")): 바꿀 것이 없으므로 다른 세션 재개 가능."
    exit 0
  fi
  # 정지 배포를 이미 live인 release에 다시 실행한 경우 refresh만 한다(v2에서는 현재 pair를 검증하는 no-op, README).
  # refresh 실패가 복구 기록을 남겼다면 위의 recoveryPending 검사에서 먼저 멈춘다.
  echo "  이미 live인 release입니다. 정지 배포이므로 --refresh-bootstrap만 실행합니다."
  SKIP_ACTIVATE=1
elif [ -n "$REL" ]; then
  lr=${LIVE#r-}; lr=${lr%-*}; rr=${REL#r-}; rr=${rr%-*}
  if git merge-base --is-ancestor "$lr" "$rr" 2>/dev/null; then
    echo "  포함되는 커밋($(git rev-list --count "$lr..$rr")개, 최근 15개):"
    git log --format='    %h %s' "$lr..$rr" | head -15
  else
    echo "  주의: live 커밋($(short "$LIVE"))이 배포할 커밋의 조상이 아닙니다(되돌리기이거나 다른 갈래)."
  fi
fi

# ---- 1·2단계: consumer 정리와 v2 세션 검사. 2단계에서 새로 생긴 세션이 보이면 1단계를 한 번 더 한다 ----
consumer_step() {
  local round=0 INST LIST ANC LEFT
  while :; do
    INST=$(installer_consumers) || stop "소비자 확인 실패: 자동 종료를 중단합니다." 3
    LIST=$(printf '%s\n' "$INST" | helper collect) || stop "소비자 목록을 읽을 수 없습니다." 3
    printf '%s\n' "$LIST" | awk -F'\t' '$3 ~ /owner-info$/ {print "  세션 owner 참고(종료 대상 제외):", $1}'
    ANC=$(printf '%s\n' "$LIST" | awk -F'\t' '$3 ~ /^ancestor:/ && $3 !~ /owner-info$/')
    LIST=$(printf '%s\n' "$LIST" | awk -F'\t' 'NF && $3 !~ /^ancestor:/ && $3 != "owner-info"')
    if [ -n "$ANC" ]; then
      echo "  이 스크립트를 실행한 프로세스 자신이 consumer입니다:"
      show "$ANC"
      [ "$CHECK_ONLY" = 1 ] || stop "Claude·Codex 세션 밖, SSH로 연 일반 터미널에서 실행하세요." 2
      echo "  [CHECK_ONLY] 조상 consumer는 종료 대상에서 뺍니다."
    fi
    if [ -z "$LIST" ]; then echo "  살아 있는 consumer가 없습니다."; return 0; fi
    header
    show "$LIST"
    show_boards "$LIST"
    if [ "$CHECK_ONLY" = 1 ]; then echo "  [CHECK_ONLY] 종료하지 않습니다."; return 0; fi
    round=$((round + 1))
    if (( round > 3 )); then
      stop "세 번 종료해도 다시 살아나는 프로세스가 있습니다. PC의 Codex 데스크톱 앱이나 다른 터미널의 Claude 세션을 끄고 다시 실행하세요." 3
    fi
    echo "  Claude 세션(tui)은 종료돼도 나중에 claude --resume 으로 이어집니다. 진행 중인 작업이 없는지 먼저 확인하세요."
    echo "  Codex app_server가 있으면 Codex daemon도 멈춥니다(끝나면 다시 시작). PC의 Codex 앱이 켜져 있으면 다시 살아납니다."
    echo "  claude-mem worker도 멈춥니다(observer용 headless claude를 다시 띄우므로, 끝나면 다시 시작)."
    printf '%s\n' "$LIST" | helper signal TERM "$A" "$INSTALLER_JS"
    case $? in
      0) ;;
      5) continue ;;
      *) stop "종료 승인을 받지 못했거나 소비자 확인에 실패했습니다." 3 ;;
    esac
    if (( ! MEM_STOPPED )); then
      local mem_pid
      mem_pid=$(pgrep -u "$(id -u)" -f "$MEMWORKER_PATTERN --daemon" | head -n 1)
      if [ -n "$mem_pid" ]; then
        MEMWORKER=$(tr '\0' '\n' < "/proc/$mem_pid/cmdline" | grep -m1 -E "$MEMWORKER_PATTERN$")
        echo "--- claude-mem worker 정지"
        if [ -n "$MEMWORKER" ] && "$HOME/.bun/bin/bun" "$MEMWORKER" stop; then MEM_STOPPED=1; else echo "  claude-mem worker 정지 실패. 그대로 진행합니다."; fi
      fi
    fi
    if printf '%s\n' "$LIST" | cut -f3 | grep -qx app_server && (( ! DAEMON_STOPPED )) && [ -x "$CODEX" ]; then
      echo "--- Codex app-server daemon 정지"
      "$CODEX" app-server daemon stop && DAEMON_STOPPED=1
    fi
    LEFT=""
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      LEFT=$(printf '%s\n' "$LIST" | helper alive)
      [ -z "$LEFT" ] && break
      sleep 1
    done
    if [ -n "$LEFT" ]; then
      echo "  TERM 뒤 10초가 지나도 남은 프로세스:"
      show "$LEFT"
      printf '%s\n' "$LEFT" | helper signal KILL "$A" "$INSTALLER_JS"
      case $? in
        0) sleep 1 ;;
        5) ;;
        *) stop "강제 종료를 중단했습니다." 3 ;;
      esac
    fi
    echo "  3초 뒤 다시 확인합니다(되살아나는 프로세스 확인)."
    sleep 3
  done
}

session_step() {
  local row state rel dest evidence quarantine held=0 root="$A/.jhw-runtime/v2"
  IR=$(inspect_v2)
  echo "  세션 검사: $IR"
  [ "$IR" = "ERR DEPLOY_SESSION_INVALID" ] || return 0
  [ -r "$A/scripts/deploy-quarantine.py" ] || stop "이 checkout에는 안전한 격리 도구가 없습니다. 세션 기록을 보존합니다." 3
  STALE=()
  while read -r state rel evidence; do
    if [ "$state" = ok ]; then
      STALE+=("$rel $evidence")
      echo "  잔여물: $rel (10분 이상 경과, 사용 중인 lease 없음)"
    else
      held=$((held + 1))
      echo "  옮길 수 없는 잔여물: $rel ($evidence)"
    fi
  done < <(find_interrupted)
  if (( ${#STALE[@]} + held == 0 )); then
    stop "세션 검사가 DEPLOY_SESSION_INVALID인데 격리할 잔여물(manifest.json이 없는 .creating·.retired 항목)을 찾지 못했습니다. 이 출력을 작업 세션에 붙여 주세요." 3
  fi
  if [ "$CHECK_ONLY" = 1 ]; then echo "  [CHECK_ONLY] 옮기지 않습니다."; return 0; fi
  (( held == 0 )) || stop "옮길 수 없는 잔여물이 있으면 세션 검사를 통과하지 못하므로 아무것도 옮기지 않았습니다. 위 이유가 풀린 뒤 다시 실행하세요." 3
  echo "  등록하거나 지우다가 끊긴 기록이라 세션 검사가 실패합니다(--prune도 같은 이유로 실패). 지우지 않고 ${QDIR/#$HOME/~} 로 옮깁니다."
  ask "위 ${#STALE[@]}개 항목을 격리할까요?" || stop "격리하지 않았습니다." 3
  mkdir -p -- "$(dirname "$QDIR")" || stop "격리 경로를 만들 수 없습니다." 1
  quarantine=$(mktemp -d -- "$QDIR.XXXXXXXX") || stop "격리 디렉터리를 만들 수 없습니다." 1
  for row in "${STALE[@]}"; do
    read -r rel evidence <<< "$row"
    dest=$(python3 "$A/scripts/deploy-quarantine.py" "$root" "$rel" --move "$evidence" "$quarantine") ||
      stop "격리를 중단했습니다: $rel. 현재 세션 상태를 다시 확인하세요." 3
    echo "  옮김: $dest"
    printf '  되돌리기: mv -Tn -- %q %q\n' "$dest" "$root/$rel"
  done
  IR=$(inspect_v2)
  echo "  세션 검사(격리 뒤): $IR"
}

stopped_window() {
IR=""
for pass in 1 2; do
  echo; echo "=== 1. 살아 있는 consumer 확인$( (( pass == 2 )) && echo ' (다시)')"
  consumer_step
  echo; echo "=== 2. 끊긴 기록 확인 (v2 세션 검사)"
  session_step
  case "$IR" in
    "OK 0"|SKIP) break ;;
    OK\ *)
      if [ "$CHECK_ONLY" = 1 ]; then echo "  살아 있는 unbound invocation ${IR#OK }개 ([CHECK_ONLY])"; break; fi
      (( pass == 1 )) || stop "살아 있는 unbound invocation이 ${IR#OK }개 남아 있습니다. 위 목록에 없는 세션이 계속 생기는지 확인하고 다시 실행하세요." 3
      echo "  살아 있는 unbound invocation ${IR#OK }개: 1단계 뒤에 새로 시작된 세션입니다. 1단계를 다시 합니다." ;;
    *)
      [ "$CHECK_ONLY" = 1 ] && break
      stop "세션 검사가 실패합니다($IR). 이 출력을 작업 세션에 붙여 주세요." 3 ;;
  esac
done

# ---- 3단계: healthcheck 컨테이너 -------------------------------------------------------------
echo; echo "=== 3. healthcheck 컨테이너"
ORDERED=()
if command -v docker >/dev/null 2>&1; then
  mapfile -t HCN < <(for h in healthy unhealthy starting; do docker ps --filter "health=$h" --format '{{.Names}}' 2>/dev/null; done | sort -u)
  # 같은 compose 프로젝트의 형제도 함께 멈춘다(형제만 남아 재시작을 반복하면 PID가 더 흔들린다).
  mapfile -t PROJ < <(for c in "${HCN[@]}"; do docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$c" 2>/dev/null; done | grep -v '^$' | sort -u)
  mapfile -t ALLC < <({ printf '%s\n' "${HCN[@]}"; for p in "${PROJ[@]}"; do docker ps --filter "label=com.docker.compose.project=$p" --format '{{.Names}}' 2>/dev/null; done; } | grep -v '^$' | sort -u)
  # 만든 순서(오래된 것 먼저): 다시 시작할 때 이 순서, 멈출 때는 반대 순서
  (( ${#ALLC[@]} )) && mapfile -t ORDERED < <(docker inspect -f '{{.Created}} {{.Name}}' "${ALLC[@]}" 2>/dev/null | sort | awk '{n=$2; sub("^/","",n); print n}')
fi
if (( ${#ORDERED[@]} == 0 )); then
  echo "  실행 중인 healthcheck 컨테이너가 없습니다."
elif [ "$CHECK_ONLY" = 1 ]; then
  echo "  실행 중: ${ORDERED[*]} ([CHECK_ONLY] 그대로 둡니다)"
else
  echo "  실행 중: ${ORDERED[*]}"
  echo "  healthcheck의 PID 변동이 활성화 직후 inventory 재측정을 흔들어 recovery_blocked를 낸 적이 있습니다(2026-10-12)."
  if ask "배포하는 동안 멈췄다가 끝나면 다시 시작할까요?"; then
    # 일부만 멈춰도 다시 시작되도록 먼저 기록한다(실행 중인 컨테이너에 docker start는 아무 일도 안 한다).
    # docker stop에 여러 개를 주면 동시에 멈추므로 반대 순서로 하나씩 멈춘다.
    STOPPED_CONTAINERS=("${ORDERED[@]}")
    for (( i=${#ORDERED[@]}-1; i>=0; i-- )); do
      docker stop "${ORDERED[$i]}" >/dev/null || echo "  ${ORDERED[$i]} 정지 실패. 그대로 진행합니다."
    done
  fi
fi

# ---- 4단계: status gate ---------------------------------------------------------------------
echo; echo "=== 4. status gate (recoveryPending 0, clear true, uncertain 0)"
gate() {
  status_json | python3 -c '
import json,sys
d=json.load(sys.stdin); inv=d.get("inventory",{})
print("  status: release=%s recoveryPending=%s clear=%s uncertain=%s counts=%s"%((d.get("releaseId") or "")[:16],d.get("recoveryPending"),inv.get("clear"),inv.get("uncertain"),inv.get("counts")))
if d.get("recoveryPending")==0 and inv.get("clear") is True and inv.get("uncertain")==0: sys.exit(0)
sys.exit(4 if inv.get("uncertain") else 3)'
}
ok=0 uncertain=0
for _ in 1 2 3; do
  gate
  case $? in 0) ok=1; break ;; 4) uncertain=1 ;; esac
  sleep 3
done
if (( ! ok )); then
  echo "  uncertain은 읽을 수 없거나 스캔 중에 바뀐 프로세스 수입니다(컨테이너 healthcheck 등). counts는 1단계 목록에 있어야 합니다."
  if (( uncertain )); then show_unclassified; fi
  p=$(status_field recoveryPending)
  if [ "$p" != 0 ]; then
    VERDICT="=== 상태 확인 필요(recoveryPending=${p:-?}): 다른 세션 재개를 보류하고 이 출력을 작업 세션에 붙여 주세요."
    exit 4
  fi
  stop "gate를 통과하지 못했습니다. 위 목록을 정리하고 다시 실행하세요." 3
fi
}
if [ "$MODE" = stopped ]; then
  stopped_window
else
  echo "  호환 배포: 기존 세션과 서비스를 유지합니다. 설치기가 게시 전에 소비자와 계약을 검증합니다."
  # 설치기도 같은 검사로 거부하지만 어떤 기록 때문인지는 알려 주지 않으므로, 활성화를 묻기 전에 확인한다.
  echo; echo "=== 2. 끊긴 기록 확인 (v2 세션 검사)"
  session_step
  case "$IR" in
    OK\ *|SKIP) ;;
    *) [ "$CHECK_ONLY" = 1 ] || stop "세션 검사가 실패합니다($IR). 이 출력을 작업 세션에 붙여 주세요." 3 ;;
  esac
fi
if [ "$CHECK_ONLY" = 1 ] || [ -z "$REL" ]; then
  VERDICT="=== CHECK_ONLY: 활성화하지 않음. live는 이전 release 그대로이므로 다른 세션 재개 가능."
  [ "$CHECK_ONLY" = 1 ] || VERDICT="=== 배포할 release가 없어 활성화하지 않음: live는 그대로이므로 다른 세션 재개 가능."
  exit 0
fi

# ---- 5단계: 활성화 --------------------------------------------------------------------------
CLAUDE_LINK="$HOME/.claude/commands/jhw"
CODEX_LINK="$HOME/.codex/skills/jhw-task"
CODEX_LINK_WAS_PRESENT=0
if [ -L "$CODEX_LINK" ] || [ -e "$CODEX_LINK" ]; then CODEX_LINK_WAS_PRESENT=1; fi
echo; echo "=== 5. 활성화"
: > "$TMP/activate.out"
rc=0; rc2=0
if [ "$MODE" = stopped ]; then
  if (( SKIP_ACTIVATE )); then
    ask "release $(short "$REL")에 --refresh-bootstrap을 실행할까요?" || stop "실행하지 않았습니다." 3
  else
    ask "release $(short "$REL")을 정지 배포(--activate 뒤 --refresh-bootstrap)로 활성화할까요?" || stop "활성화하지 않았습니다." 3
  fi
  if (( HOST_TRANSITION )); then
    # 종료되는 세션도 설정 파일을 쓰므로, 그 변경을 활성화가 만든 변경으로 보지 않게 기준을 다시 남긴다.
    # 제어 훅 링크는 세션이 쓰지 않는다. 링크가 바뀌었거나 항목을 읽을 수 없으면 세션 재개도 보류한다.
    changed="" held=0
    if ! host_wiring_evidence >"$TMP/wiring.before"; then
      held=1
    elif ! cmp -s "$TMP/wiring.initial" "$TMP/wiring.before"; then
      changed=$(host_wiring_changes "$TMP/wiring.initial" "$TMP/wiring.before")
      echo "  참고: 활성화 전에 달라진 항목(보존 비교에서 제외): $changed"
      [[ ", $changed, " != *", ~/.local/bin/jhw-control-hook, "* ]] || held=1
    fi
    if (( held )); then
      echo "  기존 설정 또는 제어 훅 보존을 확인할 수 없어 활성화하지 않았습니다."
      VERDICT="=== 상태 확인 필요(활성화 전에 멈춤, live는 이전 release 그대로): 다른 세션 재개를 보류하고 이 출력을 작업 세션에 붙여 주세요."
      exit 4
    fi
  fi
  ACTIVATING=1
  VERDICT="=== 상태 확인 필요(활성화 도중 스크립트가 끝남): 다른 세션 재개를 보류하고 이 출력을 작업 세션에 붙여 주세요."
  if (( ! SKIP_ACTIVATE )); then
    ./install.sh --activate "$REL" 2>&1 | tee "$TMP/activate.out"; rc=${PIPESTATUS[0]}
  fi
  if [ "$rc" -eq 0 ]; then
    ./install.sh --refresh-bootstrap 2>&1 | tee "$TMP/refresh.out"; rc2=${PIPESTATUS[0]}
  fi
else
  ask "release $(short "$REL")을 호환 배포(--activate-compatible)로 활성화할까요?" || stop "활성화하지 않았습니다." 3
  ACTIVATING=1
  VERDICT="=== 상태 확인 필요(활성화 도중 스크립트가 끝남): 다른 세션 재개를 보류하고 이 출력을 작업 세션에 붙여 주세요."
  ./install.sh --activate-compatible "$REL" 2>&1 | tee "$TMP/activate.out"; rc=${PIPESTATUS[0]}
fi
code=$(grep -o '"code":"[A-Z_]*"' "$TMP/activate.out" | head -1 | cut -d'"' -f4)
if [ "$code" = DEPLOY_INVENTORY_UNCERTAIN ] ||
   grep -qs '"code":"DEPLOY_INVENTORY_UNCERTAIN"' "$TMP/refresh.out"; then show_unclassified; fi
after=$(status_json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("releaseId") or "",d.get("recoveryPending"))')
cur=${after% *}; pend=${after#* }
echo "after: release=$cur recoveryPending=$pend (activate rc=$rc${code:+ $code}, refresh rc=$rc2)"
links_ok=1
if (( HOST_TRANSITION )); then
  if ! host_wiring_evidence >"$TMP/wiring.after"; then
    echo "  기존 설정 또는 제어 훅 보존을 확인할 수 없습니다."
    links_ok=0
  elif ! cmp -s "$TMP/wiring.before" "$TMP/wiring.after"; then
    echo "  기존 설정 또는 제어 훅이 달라졌습니다. 활성화 중 달라진 항목: $(host_wiring_changes "$TMP/wiring.before" "$TMP/wiring.after")"
    links_ok=0
  fi
fi
expected_link_release=$REL
if [ "$rc" -ne 0 ] && [ "$cur" = "$LIVE" ] && [ "$pend" = 0 ]; then
  expected_link_release=$LIVE
fi
# Claude 명령 링크는 필수다. 기존 Codex 링크는 활성화 뒤에도 있어야 하고, 처음부터 없던 Codex 링크만 선택 사항이다.
for l in "$CLAUDE_LINK" "$CODEX_LINK"; do
  if [ ! -L "$l" ] && [ ! -e "$l" ]; then
    if [ "$l" = "$CLAUDE_LINK" ] || (( CODEX_LINK_WAS_PRESENT )); then
      echo "  링크 확인 실패: ${l/#$HOME/~} 없음"
      links_ok=0
    fi
    continue
  fi
  t=$(readlink -f "$l" 2>/dev/null)
  if [ "$l" = "$CLAUDE_LINK" ]; then
    expected="$A/.jhw-runtime/releases/$expected_link_release/skills/claude"
  else
    expected="$A/.jhw-runtime/releases/$expected_link_release/skills/codex/jhw-task"
  fi
  if [ "$t" = "$expected" ] && [ -e "$t" ]; then
    echo "  링크 확인: ${l/#$HOME/~} → 예상 release"
  else
    echo "  링크 확인 실패: ${l/#$HOME/~} → ${t/#$HOME/~}"
    links_ok=0
  fi
done
if [ "$rc" -eq 0 ] && [ "$rc2" -eq 0 ] && [ "$cur" = "$REL" ] && [ "$pend" = 0 ] && (( links_ok )); then
  VERDICT="=== 배포 완료($(short "$REL")): Claude·Codex 세션을 지금 다시 시작해도 됩니다.${NOTE:+ $NOTE}"
  if [ "$MODE" = compatible ]; then
    VERDICT="=== 배포 완료($(short "$REL")): 열린 세션은 그대로 쓰면 됩니다. hook과 control은 다음 호출부터, MCP 도구는 새 세션이나 Claude Code의 /mcp 재연결부터 새 버전을 씁니다.${NOTE:+ $NOTE}"
  fi
  exit 0
elif [ "$rc" -ne 0 ] && [ "$cur" = "$LIVE" ] && [ "$pend" = 0 ] && (( links_ok )) && (( ! SKIP_ACTIVATE )); then
  VERDICT="=== 배포 거부(rc $rc${code:+, $code}), live는 이전 release 그대로: 다른 세션 재개 가능. 위 출력을 작업 세션에 붙여 주세요."
  if [ "$code" = DEPLOY_COMPATIBILITY_MISMATCH ]; then
    if [ "$MODE" = stopped ]; then
      VERDICT+=" 정지 배포에서도 후보가 거부됐습니다. 로그의 reason을 확인하고 후보 또는 이행 경로를 수정하세요."
    else
      VERDICT+=" 해당 변경을 지원하는 정지 이행 경로가 있는지 README 「배포」 표에서 확인하세요."
    fi
  elif grep -q '"reason":"publication_time_limit"' "$TMP/activate.out"; then
    VERDICT+=" 파일이 바뀐 것이 아니라 게시 직전 확인이 제한 시간을 넘었습니다. 서버가 한가할 때 같은 명령을 다시 실행하세요."
  elif [ "$MODE" = compatible ] && grep -q '"reason":"unbound_incompatible"' "$TMP/activate.out"; then
    VERDICT+=" 이번 버전과 함께 쓸 수 없는 이전 버전의 호출이 실행 중입니다. 오래 열려 있던 세션을 닫고 다시 실행하거나 --stopped를 쓰세요."
  fi
  exit "$rc"
fi
VERDICT="=== 상태 확인 필요(activate rc $rc, refresh rc $rc2, current=$cur, recoveryPending=$pend, 링크 ${links_ok}): 다른 세션 재개를 보류하고 위 출력을 작업 세션에 붙여 주세요."
exit 4
