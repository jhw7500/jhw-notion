#!/usr/bin/env bash
# 임시 checkout과 가짜 설치기로 호스트 배포 분기만 검사한다.
set -euo pipefail
driver=$(realpath "$(dirname "$0")/jhw-deploy.sh")
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
export HOME="$fixture/home" CHECK_ONLY=1
mkdir -p "$HOME" "$fixture/repo" "$fixture/bin"
cd "$fixture/repo"
git init -q
echo .jhw-runtime/ > .gitignore
cat > install.sh <<'STUB'
#!/usr/bin/env python3
import json, os, sys
assert sys.argv[1] == "--status"
d = dict(code="DEPLOY_STATUS", releaseId=os.environ["FIXTURE_LIVE"], recoveryPending=0,
         inventory=dict(clear=True, uncertain=0, counts={}))
if len(sys.argv) == 3:
    d["candidate"] = dict(releaseId=sys.argv[2], activationMode=os.environ["FIXTURE_MODE"])
print(json.dumps(d))
STUB
chmod +x install.sh
git add .
git -c user.name=test -c user.email=test@localhost commit -qm fixture
revision=$(git rev-parse HEAD)
rel="r-$revision-$(printf '%064d' 1)"
mkdir -p ".jhw-runtime/releases/$rel"
echo '{"dirty":false}' > ".jhw-runtime/releases/$rel/manifest.json"
export FIXTURE_LIVE="r-$(printf '%040d' 0)-$(printf '%064d' 0)"
# 빈 inventory를 사용한다. 실제 호스트의 프로세스/컨테이너에 접근하지 않는다.
cat > "$fixture/bin/node" <<'STUB'
#!/bin/sh
case "$*" in *runtime-store.mjs*) echo "OK 0";; esac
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
export FIXTURE_MODE=unknown
if run; then exit 1; fi
if grep -q '=== 1\.' "$fixture/output"; then exit 1; fi
export FIXTURE_MODE=compatible FIXTURE_LIVE=$rel
run
grep -q '이미 live인 release' "$fixture/output"
echo '4개 배포 분기 통과'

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
