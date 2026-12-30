#!/usr/bin/env bash
# 임시 checkout과 가짜 설치기로 호스트 배포 분기만 검사한다.
set -euo pipefail
driver=$(realpath "$(dirname "$0")/jhw-deploy.sh")
fixture=$(mktemp -d)
resident=
trap '[[ -z $resident ]] || kill "$resident"; rm -rf -- "$fixture"' EXIT
export HOME="$fixture/home" CHECK_ONLY=1
mkdir -p "$HOME" "$fixture/repo" "$fixture/bin"
cd "$fixture/repo"
git init -q
echo .jhw-runtime/ > .gitignore
cat > install.sh <<'STUB'
#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
home, live = Path(os.environ["HOME"]), Path(os.environ["HOME"], "fixture-live")
change = os.environ.get("FIXTURE_CHANGE", "")
if sys.argv[1].startswith(os.environ.get("FIXTURE_REFUSED_BY", "--activate")) and "FIXTURE_REFUSED" in os.environ:
    print(json.dumps(dict(error=dict(code=os.environ["FIXTURE_REFUSED"])), separators=(",", ":")))
    sys.exit(1)
if sys.argv[1] == "--activate":
    live.write_text(sys.argv[2])
    if change == "config-during-activation":
        (home / ".codex/config.toml").write_text('token = "fixture-secret-after"\n')
    elif change == "hook-during-activation":
        (home / ".local/bin/jhw-control-hook").unlink()
        (home / ".local/bin/jhw-control-hook").symlink_to("/bin/false")
    elif change == "symlink-during-activation":
        (home / ".gemini/settings.json").rename(home / "moved.json")
        (home / ".gemini/settings.json").symlink_to(home / "moved.json")
    print(json.dumps(dict(code="DEPLOY_ACTIVATED"), separators=(",", ":")))
    sys.exit()
if sys.argv[1] == "--refresh-bootstrap":
    sys.exit()
if sys.argv[1] == "--activate-compatible":
    # 실제 설치기처럼, 등록하거나 지우다가 끊긴 기록(manifest.json 없음)이 하나라도 있으면 거부한다.
    if any(not (d / "manifest.json").exists() for d in Path(".jhw-runtime/v2").glob("invocations/*/.[cr]*")):
        print(json.dumps(dict(error=dict(code="DEPLOY_SESSION_INVALID")), separators=(",", ":")))
        sys.exit(1)
    live.write_text(sys.argv[2])
    print(json.dumps(dict(code="DEPLOY_COMPATIBLE_ACTIVATED"), separators=(",", ":")))
    sys.exit()
assert sys.argv[1] == "--status"
asked, hook = home / "fixture-candidate-asked", home / ".local/bin/jhw-control-hook"
if len(sys.argv) == 3:
    asked.touch()  # 이 조회 바로 뒤에 첫 기준을 남긴다
elif asked.exists() and not live.exists():
    if change == "claude-before-activation":  # 종료되는 세션이 자기 설정 파일을 쓰는 상황
        with (home / ".claude.json").open("a") as stream:
            stream.write("fixture-secret-session\n")
    elif change == "hook-before-activation":
        hook.unlink(); hook.symlink_to("/bin/false")
    elif change == "hook-lost-before-activation":
        hook.unlink(missing_ok=True)
d = dict(code="DEPLOY_STATUS", releaseId=live.read_text() if live.exists() else os.environ["FIXTURE_LIVE"], recoveryPending=0,
         inventory=dict(clear="FIXTURE_COUNTS" not in os.environ, uncertain=0, counts={}))
if "FIXTURE_COUNTS" in os.environ:
    d["inventory"]["uncertain"], d["inventory"]["counts"]["tui"] = map(int, os.environ["FIXTURE_COUNTS"].split())
if len(sys.argv) == 3:
    d["candidate"] = dict(releaseId=sys.argv[2], activationMode=os.environ["FIXTURE_MODE"])
    if os.environ.get("FIXTURE_OLD_INSTALLER") != "1":
        d["candidate"]["mcpContractVerified"] = True
    if os.environ.get("FIXTURE_HOST_TRANSITION") == "1":
        d["candidate"]["hostWiringTransition"] = True
print(json.dumps(d))
STUB
chmod +x install.sh
mkdir scripts
cp "$(dirname "$driver")/deploy-quarantine.py" scripts/
# 판별하지 못한 프로세스 목록만 정해 준다. 한 줄이 점검 한 번의 결과이고, 마지막 줄은 계속 되풀이한다.
# FIXTURE_UNREAD는 환경 변수까지 읽는 점검(판정 함수를 넘긴 호출)에서만 나오는 것이다.
cat > scripts/runtime-safety.mjs <<'STUB'
const samples = (process.env.FIXTURE_UNCLASSIFIED ?? '[]').split('\n').map(line => JSON.parse(line));
const unread = JSON.parse(process.env.FIXTURE_UNREAD ?? '[]');
let next = 0;
export const inspectUnclassified = process.env.FIXTURE_NO_LIST ? undefined
  : (options, verify) => [...samples[Math.min(next++, samples.length - 1)], ...(verify ? unread : [])];
STUB
git add .
git -c user.name=test -c user.email=test@localhost commit -qm fixture
revision=$(git rev-parse HEAD)
rel="r-$revision-$(printf '%064d' 1)"
mkdir -p ".jhw-runtime/releases/$rel"
echo '{"dirty":false}' > ".jhw-runtime/releases/$rel/manifest.json"
export FIXTURE_LIVE="r-$(printf '%040d' 0)-$(printf '%064d' 0)"
old_rel=$FIXTURE_LIVE
# 빈 inventory를 사용한다. 실제 호스트의 프로세스/컨테이너에 접근하지 않는다.
export REAL_NODE=$(command -v node)
cat > "$fixture/bin/node" <<'STUB'
#!/bin/sh
case "$*" in *inspectUnclassified*) exec "$REAL_NODE" "$@";; *runtime-store.mjs*) ;; *) exit 0;; esac
if [ -n "${FIXTURE_SCAN:-}" ]; then echo "$FIXTURE_SCAN"; exit 0; fi
for d in .jhw-runtime/v2/invocations/*/.[cr]*; do
  if [ -d "$d" ] && [ ! -e "$d/manifest.json" ]; then echo "ERR DEPLOY_SESSION_INVALID"; exit 0; fi
done
echo "OK 0"
STUB
printf '#!/bin/sh\nexit 0\n' > "$fixture/bin/docker"
chmod +x "$fixture/bin/"*
export PATH="$fixture/bin:$PATH"
run() { "$driver" --checkout "$PWD" >"$fixture/output" 2>&1 || { local rc=$?; cat "$fixture/output"; return "$rc"; }; }
export FIXTURE_MODE=compatible
run
grep -q '호환 배포: 기존 세션' "$fixture/output"
if grep -q '=== 1\.' "$fixture/output"; then exit 1; fi
export FIXTURE_MODE=stopped
run
grep -q '=== 1\.' "$fixture/output"
grep -q '=== 4\.' "$fixture/output"
if FIXTURE_OLD_INSTALLER=1 run; then exit 1; fi
grep -q '기존 MCP 도구 계약 검증' "$fixture/output"
if grep -q '=== 1\.' "$fixture/output"; then exit 1; fi
export FIXTURE_MODE=unknown
if run; then exit 1; fi
if grep -q '=== 1\.' "$fixture/output"; then exit 1; fi
export FIXTURE_MODE=compatible FIXTURE_LIVE=$rel
run
grep -q '이미 live인 release' "$fixture/output"
echo '5개 배포 분기 통과'

# 활성화 뒤 링크는 성공 시 후보 release, 거부 시 이전 live release를 가리켜야 세션 재개를 허용한다.
sed -n '/^code=$(grep/,/^exit 4$/p' "$driver" > "$fixture/link-verdict.sh"
mkdir -p \
  ".jhw-runtime/releases/$rel/skills/claude" \
  ".jhw-runtime/releases/$rel/skills/codex/jhw-task" \
  ".jhw-runtime/releases/$rel/skills/wrong" \
  ".jhw-runtime/releases/$old_rel/skills/claude" \
  ".jhw-runtime/releases/$old_rel/skills/codex/jhw-task" \
  ".jhw-runtime/releases/$old_rel/skills/wrong" \
  "$HOME/.claude/commands" "$HOME/.codex/skills"
check_link_verdict() {
  local expected_rc=$1 activate_rc=$2 current=$3 claude_release=$4 claude_suffix=$5
  local codex_release=$6 codex_was_present=$7 codex_suffix=${8:-skills/codex/jhw-task} result=0
  rm -f "$HOME/.claude/commands/jhw" "$HOME/.codex/skills/jhw-task"
  if [[ $claude_release != missing ]]; then
    ln -s "$PWD/.jhw-runtime/releases/$claude_release/$claude_suffix" "$HOME/.claude/commands/jhw"
  fi
  if [[ $codex_release != missing ]]; then
    ln -s "$PWD/.jhw-runtime/releases/$codex_release/$codex_suffix" "$HOME/.codex/skills/jhw-task"
  fi
  (
    TMP=$(mktemp -d "$fixture/link-tmp.XXXXXX")
    printf '%s\n' "${FIXTURE_RESULT:-{\"code\":\"DEPLOY_COMPATIBILITY_MISMATCH\"\}}" > "$TMP/activate.out"
    status_json() { printf '{"releaseId":"%s","recoveryPending":0}\n' "$current"; }
    A=$PWD REL=$rel LIVE=$old_rel rc=$activate_rc rc2=0 SKIP_ACTIVATE=0 NOTE="" MODE=${FIXTURE_LINK_MODE:-stopped}
    CLAUDE_LINK="$HOME/.claude/commands/jhw" CODEX_LINK="$HOME/.codex/skills/jhw-task"
    HOST_TRANSITION=0 CODEX_LINK_WAS_PRESENT=$codex_was_present
    short() { local release=${1#r-}; printf '%s' "${release:0:7}"; }
    trap 'printf "%s\n" "$VERDICT"' EXIT
    source "$fixture/link-verdict.sh"
  ) > "$fixture/output" 2>&1 || result=$?
  [[ $result == "$expected_rc" ]]
}
check_link_verdict 0 0 "$rel" "$rel" skills/claude missing 0
grep -q '배포 완료' "$fixture/output"
check_link_verdict 1 1 "$old_rel" "$old_rel" skills/claude missing 0
grep -q '정지 배포에서도 후보가 거부' "$fixture/output"
if grep -q -- '--stopped' "$fixture/output"; then exit 1; fi
check_link_verdict 4 1 "$old_rel" "$rel" skills/claude missing 0
grep -q '상태 확인 필요' "$fixture/output"
check_link_verdict 4 1 "$old_rel" missing skills/claude missing 0
grep -q '상태 확인 필요' "$fixture/output"
check_link_verdict 4 1 "$old_rel" "$old_rel" skills/wrong missing 0
grep -q '상태 확인 필요' "$fixture/output"
check_link_verdict 4 1 "$old_rel" "$old_rel" skills/claude missing 1
grep -q '상태 확인 필요' "$fixture/output"
check_link_verdict 1 1 "$old_rel" "$old_rel" skills/claude "$old_rel" 1
grep -q '배포 거부' "$fixture/output"
check_link_verdict 4 1 "$old_rel" "$old_rel" skills/claude "$old_rel" 1 skills/wrong
grep -q '상태 확인 필요' "$fixture/output"
echo '8개 링크 판정 분기 통과'

# 호환 배포는 세션을 끄지 않으므로 재시작이 아니라 적용 시점을 안내한다.
FIXTURE_LINK_MODE=compatible check_link_verdict 0 0 "$rel" "$rel" skills/claude missing 0
grep -q '열린 세션은 그대로 쓰면 됩니다' "$fixture/output"
if grep -q '다시 시작해도 됩니다' "$fixture/output"; then exit 1; fi
FIXTURE_LINK_MODE=compatible FIXTURE_RESULT='{"error":{"code":"DEPLOY_CONSUMERS_ACTIVE","reason":"unbound_incompatible"}}' \
  check_link_verdict 1 1 "$old_rel" "$old_rel" skills/claude missing 0
grep -q '오래 열려 있던 세션을 닫고' "$fixture/output"
FIXTURE_LINK_MODE=compatible FIXTURE_RESULT='{"error":{"code":"DEPLOY_CONSUMERS_ACTIVE"}}' \
  check_link_verdict 1 1 "$old_rel" "$old_rel" skills/claude missing 0
if grep -q '오래 열려 있던 세션을 닫고' "$fixture/output"; then exit 1; fi
echo '3개 호환 배포 안내 분기 통과'

# 게시 구간의 시간 초과는 파일이 바뀐 거부와 코드가 같으므로 reason이 있을 때만 다시 실행하라고 안내한다.
for mode in compatible stopped; do
  FIXTURE_LINK_MODE=$mode FIXTURE_RESULT='{"error":{"code":"DEPLOY_SOURCE_CHANGED","reason":"publication_time_limit"}}' \
    check_link_verdict 1 1 "$old_rel" "$old_rel" skills/claude missing 0
  grep -q '서버가 한가할 때 같은 명령을 다시 실행' "$fixture/output"
done
FIXTURE_LINK_MODE=compatible FIXTURE_RESULT='{"error":{"code":"DEPLOY_SOURCE_CHANGED"}}' \
  check_link_verdict 1 1 "$old_rel" "$old_rel" skills/claude missing 0
if grep -q '서버가 한가할 때' "$fixture/output"; then exit 1; fi
echo '3개 게시 시간 초과 안내 분기 통과'

# 등록하거나 지우다가 끊긴 기록이 있으면 호환 배포도 활성화를 묻기 전에 격리를 묻는다. 기록 폴더와 격리 도구는 실제 것을 쓴다.
group="b-$(printf '1%.0s' {1..64})"
records="$PWD/.jhw-runtime/v2/invocations/$group"
interrupted() {
  if [[ $1 == .retired.* ]]; then  # lease까지 지우고 폴더만 남은 기록
    mkdir -m 700 "$records/$1"
    touch -d "$2" "$records/$1"
    return
  fi
  mkdir -m 700 "$records/.creating.i-$1"
  install -m 600 /dev/null "$records/.creating.i-$1/lease"
  touch -d "$2" "$records/.creating.i-$1"
}
old_record=$(printf 'a%.0s' {1..32}) new_record=$(printf 'b%.0s' {1..32})
run_compatible() {
  local expected=$1 answers=$2 result=0
  rm -rf -- "$HOME" .jhw-runtime/v2
  mkdir -p "$HOME/.claude/commands" "$records" .jhw-runtime/v2/{invocation-index,sessions}
  install -m 600 /dev/null ".jhw-runtime/v2/invocation-index/$group.lock"
  ln -s "$PWD/.jhw-runtime/releases/$rel/skills/claude" "$HOME/.claude/commands/jhw"
  shift 2
  while (( $# )); do interrupted "$1" "$2"; shift 2; done
  printf "$answers" | env --default-signal=PIPE -u CLAUDECODE -u CODEX_THREAD_ID CHECK_ONLY=0 \
    FIXTURE_MODE=compatible FIXTURE_LIVE="$old_rel" timeout 60 script -qec "'$driver' --checkout '$PWD'" /dev/null > "$fixture/output" 2>&1 || result=$?
  if [[ $result != "$expected" ]]; then
    echo "호환 배포의 끊긴 기록 처리: 종료 코드 $result, 기대 $expected"
    cat "$fixture/output"
    return 1
  fi
}
run_compatible 0 'y\n'
grep -q '^=== 배포 완료' "$fixture/output"
if grep -q '격리할까요' "$fixture/output"; then exit 1; fi
run_compatible 0 'y\ny\n' "$old_record" '20 minutes ago'
grep -q '1개 항목을 격리할까요' "$fixture/output"
grep -q '^=== 배포 완료' "$fixture/output"
[[ ! -e $records/.creating.i-$old_record ]]
[[ -f $(echo "$HOME"/jhw-deploy-quarantine/*/invocations/"$group/.creating.i-$old_record/lease") ]]
retired_record=".retired.i-$old_record.$new_record"
run_compatible 0 'y\ny\n' "$retired_record" '20 minutes ago'
grep -q '1개 항목을 격리할까요' "$fixture/output"
grep -q '^=== 배포 완료' "$fixture/output"
[[ ! -e $records/$retired_record ]]
[[ -d $(echo "$HOME"/jhw-deploy-quarantine/*/invocations/"$group/$retired_record") ]]
run_compatible 3 'n\n' "$old_record" '20 minutes ago'
grep -q '^=== 배포 안 함' "$fixture/output"
[[ -e $records/.creating.i-$old_record && ! -e $HOME/fixture-live ]]
# 옮길 수 없는 기록이 하나라도 있으면 이유를 보여 주고, 묻지도 옮기지도 않는다.
run_compatible 3 'y\ny\n' "$old_record" '20 minutes ago' "$new_record" '1 minute ago'
grep -q "$new_record (생긴 지 10분이 지나지 않음" "$fixture/output"
grep -q '^=== 배포 안 함' "$fixture/output"
if grep -q '격리할까요' "$fixture/output"; then exit 1; fi
[[ -e $records/.creating.i-$old_record && -e $records/.creating.i-$new_record && ! -e $HOME/fixture-live ]]
# 끊긴 기록과 관계없이 검사 자체가 실패해도 활성화를 묻지 않는다.
FIXTURE_SCAN='ERR node' run_compatible 3 'y\n'
grep -q '세션 검사가 실패합니다(ERR node)' "$fixture/output"
[[ ! -e $HOME/fixture-live ]]
rm -rf -- .jhw-runtime/v2
echo '6개 호환 배포 격리 분기 통과'

# host wiring 전환을 가짜 설치기로 끝까지 실행한다. 설정은 임시 HOME에만 있고 소비자 목록은 비어 있다.
# 스크립트는 Claude·Codex 세션 안에서 멈추므로 그 표시를 이 시험 실행에서만 뺀다.
run_transition() {
  local expected=$1 change=$2 result=0 name
  rm -rf -- "$HOME"
  mkdir -p "$HOME"/{.claude/commands,.codex,.gemini,.config/opencode,.local/bin}
  for name in .claude.json .claude/settings.json .codex/hooks.json .gemini/settings.json .config/opencode/opencode.json; do
    echo '{"token":"fixture-secret-before"}' > "$HOME/$name"
  done
  echo 'token = "fixture-secret-before"' > "$HOME/.codex/config.toml"
  [[ $change == hook-missing ]] || ln -s /bin/true "$HOME/.local/bin/jhw-control-hook"
  ln -s "$PWD/.jhw-runtime/releases/$rel/skills/claude" "$HOME/.claude/commands/jhw"
  # CI 실행기는 SIGPIPE를 무시한 채 명령을 띄운다. 그러면 스크립트의 PIPE trap이 듣지 않으므로 터미널에서처럼 되돌린다.
  printf 'y\ny\ny\n' | env --default-signal=PIPE -u CLAUDECODE -u CODEX_THREAD_ID CHECK_ONLY=0 FIXTURE_MODE=stopped \
    FIXTURE_LIVE="$old_rel" FIXTURE_HOST_TRANSITION=1 FIXTURE_CHANGE="$change" \
    timeout 60 script -qec "'$driver' --checkout '$PWD'" /dev/null > "$fixture/output" 2>&1 || result=$?
  if [[ $result != "$expected" ]] || grep -q 'fixture-secret' "$fixture/output" ||
     grep -Rq 'fixture-secret' "$HOME/jhw-deploy-logs"; then
    echo "host wiring 전환($change): 종료 코드 $result, 기대 $expected"
    cat "$fixture/output"
    return 1
  fi
}
run_transition 0 none
grep -q 'host wiring 전환' "$fixture/output"
grep -q '^=== 배포 완료' "$fixture/output"
if grep -q '달라진 항목' "$fixture/output"; then exit 1; fi
run_transition 0 claude-before-activation
grep -q '활성화 전에 달라진 항목.*: ~/.claude.json' "$fixture/output"
grep -q '^=== 배포 완료' "$fixture/output"
check_transition_held() {
  run_transition 4 "$1"
  grep -q "$2" "$fixture/output"
  grep -q '^=== 상태 확인 필요' "$fixture/output"
  if grep -Eq '재개 가능|다시 시작해도 됩니다' "$fixture/output"; then exit 1; fi
}
for change in hook-before-activation hook-lost-before-activation; do
  check_transition_held "$change" '활성화하지 않았습니다'
  grep -q '~/.local/bin/jhw-control-hook' "$fixture/output"
  [[ ! -e $HOME/fixture-live ]]
done
check_transition_held config-during-activation '활성화 중 달라진 항목: ~/.codex/config.toml'
check_transition_held hook-during-activation '활성화 중 달라진 항목: ~/.local/bin/jhw-control-hook'
check_transition_held symlink-during-activation '확인할 수 없는 항목: ~/.gemini/settings.json'
run_transition 4 hook-missing
grep -q '확인할 수 없는 항목: ~/.local/bin/jhw-control-hook' "$fixture/output"
grep -q '^=== 배포 안 함' "$fixture/output"
if grep -q '=== 1\.' "$fixture/output"; then exit 1; fi
echo '8개 host wiring 전환 보존 판정 통과'

# 프로세스 점검이 거부하면 판별하지 못한 프로세스를 보여 준다. 설치기 출력에는 PID가 없으므로 스크립트가 따로 찾는다.
# 점검 사이의 대기는 이 분기에서만 없앤다.
printf '#!/bin/sh\nexit 0\n' > "$fixture/bin/sleep"
chmod +x "$fixture/bin/sleep"
python3 -I -S -c 'import signal; signal.pause()' fixture-secret-argument > /dev/null 2>&1 &
resident=$!
row() { printf '{"pid":%s,"cause":"%s","stopsCompatible":%s}' "$1" "$2" "${3:-false}"; }
list_changed=$(row null pid_set_changed)
always=$(row "$resident" classification_unknown)
run_refused() { # 기대 종료 코드, 배포 방식, 환경 변수...
  local expected=$1 mode=$2 result=0
  shift 2
  rm -rf -- "$HOME"
  mkdir -p "$HOME/.claude/commands"
  ln -s "$PWD/.jhw-runtime/releases/$old_rel/skills/claude" "$HOME/.claude/commands/jhw"
  printf 'y\ny\ny\n' | env --default-signal=PIPE -u CLAUDECODE -u CODEX_THREAD_ID CHECK_ONLY=0 \
    FIXTURE_MODE="$mode" FIXTURE_LIVE="$old_rel" "$@" \
    timeout 60 script -qec "'$driver' --checkout '$PWD'" /dev/null > "$fixture/output" 2>&1 || result=$?
  if [[ $result != "$expected" ]] || grep -q 'fixture-secret' "$fixture/output" ||
     grep -Rq 'fixture-secret' "$HOME/jhw-deploy-logs"; then
    echo "프로세스 점검 거부($mode $*): 종료 코드 $result, 기대 $expected"
    cat "$fixture/output"
    return 1
  fi
}
# PID는 앞뒤 경계까지 맞춘다. 짧은 PID는 commit이나 로그 이름의 숫자와 겹칠 수 있다.
shows_pid() { grep -Eq "(^|[ ,])$1([^0-9a-f]|\$)" "$fixture/output"; }
# 계속 남아 있는 것은 PID와 이유를, 잠깐 나타난 것은 수만 보여 준다.
run_refused 3 stopped FIXTURE_COUNTS='2 0' FIXTURE_UNCLASSIFIED="[$always,$(row 4100001 process_vanished),$list_changed]
[$always,$(row 4100002 identity_changed)]
[$always]"
# grep 3.7의 `.`은 UTF-8에서 일부 한글과 맞지 않으므로 한글을 `.*`로 건너뛰지 않는다.
grep -Eq "^ +$resident +python3 +부모 $$ " "$fixture/output"
grep -q '판별할 수 없음(classification_unknown)' "$fixture/output"
grep -q "ps -ww -o pid,args -p $resident" "$fixture/output"
grep -q '잠깐 나타난 프로세스 2개, 목록이 바뀐 점검 5번 중 1번' "$fixture/output"
if shows_pid 4100001 || shows_pid 4100002; then exit 1; fi
grep -q '^=== 배포 안 함' "$fixture/output"
[[ ! -e $HOME/fixture-live ]]
# 다시 보니 없으면 없다고 한다. 소비자 때문에만 거부됐거나 목록을 낼 수 없는 설치기이면 지금까지처럼 수만 보여 준다.
run_refused 3 stopped FIXTURE_COUNTS='1 0' FIXTURE_UNREAD="[$(row 4400001 record_unreadable true)]"
grep -q '지금은 판별하지 못한 프로세스가 없습니다' "$fixture/output"
grep -q '계속 거부되면 이 출력을 작업 세션에' "$fixture/output"
run_refused 3 stopped FIXTURE_COUNTS='0 1' FIXTURE_UNCLASSIFIED="[$always]"
if shows_pid "$resident" || grep -q '판별하지 못한 프로세스' "$fixture/output"; then exit 1; fi
run_refused 3 stopped FIXTURE_COUNTS='1 0' FIXTURE_NO_LIST=1
grep -q '확인할 수 없습니다' "$fixture/output"
grep -q '^=== 배포 안 함' "$fixture/output"
# 많으면 20개까지만 보여 주고 나머지는 수로 알린다. 이미 끝난 프로세스는 그렇다고 적는다.
many=$(for n in {4200001..4200023}; do row "$n" record_unreadable; printf ,; done)
run_refused 3 stopped FIXTURE_COUNTS='23 0' FIXTURE_UNCLASSIFIED="[${many%,}]"
[[ $(grep -Ec '^ +42000[0-9]{2} +이미 끝남' "$fixture/output") == 20 ]]
grep -q '그 밖에 3개' "$fixture/output"
# 활성화가 거부해도 같은 안내를 하고 판정과 종료 코드는 그대로 둔다. 다른 거부에서는 찾지 않는다.
run_refused 1 stopped FIXTURE_REFUSED=DEPLOY_INVENTORY_UNCERTAIN FIXTURE_UNCLASSIFIED="[$always]"
shows_pid "$resident"
grep -q '^=== 배포 거부(rc 1, DEPLOY_INVENTORY_UNCERTAIN), live는 이전 release 그대로' "$fixture/output"
run_refused 1 stopped FIXTURE_REFUSED=DEPLOY_CONSUMERS_ACTIVE FIXTURE_UNCLASSIFIED="[$always]"
if shows_pid "$resident" || grep -q '판별하지 못한 프로세스' "$fixture/output"; then exit 1; fi
# 활성화 다음의 bootstrap 갱신이 거부해도 보여 준다.
run_refused 4 stopped FIXTURE_REFUSED=DEPLOY_INVENTORY_UNCERTAIN FIXTURE_REFUSED_BY=--refresh-bootstrap \
  FIXTURE_UNCLASSIFIED="[$always]"
shows_pid "$resident"
grep -q '^=== 상태 확인 필요(activate rc 0, refresh rc 1,' "$fixture/output"
# 세션을 연 채 하는 배포는 이 저장소의 런타임 파일을 가리키는 것만 거부하므로 그것만 보여 준다. 그 배포는 실행 중인
# 서버의 환경 변수도 읽으므로, 환경 변수를 읽지 못한 것도 보여 준다.
run_refused 1 compatible FIXTURE_REFUSED=DEPLOY_INVENTORY_UNCERTAIN \
  FIXTURE_UNCLASSIFIED="[$always,$(row 4300001 record_unreadable true),$list_changed]" \
  FIXTURE_UNREAD="[$(row 4400001 record_unreadable true)]"
shows_pid 4300001
shows_pid 4400001
if shows_pid "$resident" || grep -q '목록이 바뀐' "$fixture/output"; then exit 1; fi
kill "$resident"
resident=
rm "$fixture/bin/sleep"
echo '9개 프로세스 점검 거부 안내 분기 통과'

# 출력은 뒤에서 도는 tee가 화면과 로그에 쓴다. script가 만든 터미널은 배포 스크립트가 끝나면 바로 닫히므로,
# 스크립트는 tee가 다 쓸 때까지 기다려야 한다. 가짜 tee로 쓰기가 늦는 경우, 끝나지 않는 경우, 먼저 죽은 경우를
# 만든다. 스크립트 안의 다른 tee(-ia가 아닌 것)는 그대로 둔다.
real_tee=$(command -v tee)
fake_tee() {
  printf '#!/bin/bash\n[[ $1 == -ia ]] || exec %q "$@"\n%s\n' "$real_tee" "$1" > "$fixture/bin/tee"
  chmod +x "$fixture/bin/tee"
}
fake_tee "all=\$(cat); sleep 0.5; printf '%s\n' \"\$all\" | '$real_tee' \"\$@\""
run_transition 0 none
grep -q '^=== 배포 완료' "$fixture/output"
grep -q '^=== 배포 완료' "$HOME"/jhw-deploy-logs/*.log
fake_tee "trap '' HUP; echo \$\$ > '$fixture/stuck'; cat > /dev/null; exec sleep 60"
started=$SECONDS
run_transition 0 none
(( SECONDS - started < 30 ))
kill "$(cat "$fixture/stuck")"
fake_tee 'exit 0'
run_transition 141 none
grep -q '^=== 배포 안 함' "$HOME"/jhw-deploy-logs/*.log
rm "$fixture/bin/tee"
echo '3개 출력 마무리 분기 통과'

# 실제 EXIT trap을 별도 셸에서 실행해 복원 후 최종 출력과 종료 코드를 확인한다.
sed -n '/^start_containers() {/,/^trap restore EXIT$/p' "$driver" > "$fixture/restore.sh"
mkdir -p "$HOME/.bun/bin"
printf '#!/bin/sh\necho worker >> "$CALLS"\nexit "$WORKER_RC"\n' > "$HOME/.bun/bin/bun"
printf '#!/bin/sh\necho daemon >> "$CALLS"\nexit "$DAEMON_RC"\n' > "$fixture/bin/codex"
chmod +x "$HOME/.bun/bin/bun" "$fixture/bin/codex"
export CALLS="$fixture/calls"
check_restore() {
  local expected=$1 rc=0
  export STATE=$2 WORKER_RC=$3 DAEMON_RC=$4
  : > "$CALLS"
  (
    set +e
    TMP=$(mktemp -d "$fixture/tmp.XXXXXX")
    LOG="$fixture/log" MEM_STOPPED=1 DAEMON_STOPPED=1 MEMWORKER=fixture CODEX="$fixture/bin/codex"
    exec {log_fd}>>"$LOG"
    VERDICT='=== 배포 완료(fixture)'
    STOPPED_CONTAINERS=(first second)
    docker() {
      if [[ $1 == start ]]; then
        echo "$2" >> "$CALLS"
        [[ $2 != first || $STATE != start-failure ]]
      elif [[ ${!#} == second ]]; then echo healthy
      elif [[ $STATE == inspect-failure ]]; then return 1
      else echo "$STATE"; fi
    }
    sleep() { :; }
    source "$fixture/restore.sh"
    exit "${5:-0}"
  ) > "$fixture/output" 2>&1 || rc=$?
  [[ $rc == "$expected" ]]
  [[ $(cat "$CALLS") == $'first\nsecond\nworker\ndaemon' ]]
  if [[ $STATE == healthy || $STATE == none ]] && (( ! WORKER_RC && ! DAEMON_RC )); then
    grep -q '^=== 배포 완료' "$fixture/output"
  else
    grep -q '^=== 서비스 복원 실패' "$fixture/output"
    ! grep -q '^=== 배포 완료' "$fixture/output"
  fi
}
check_restore 0 healthy 0 0
check_restore 0 none 0 0
for state in start-failure unhealthy starting stopped inspect-failure; do
  check_restore 4 "$state" 0 0
done
check_restore 4 healthy 1 0
check_restore 4 healthy 0 1
check_restore 3 unhealthy 0 0 3
echo '10개 서비스 복원 분기 통과'
