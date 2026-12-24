#!/usr/bin/env bash
# jhw-host-wiring-readiness-contract: 1
set -euo pipefail

if [[ ${JHW_HOST_WIRING_TRANSITION_INNER:-0} != 1 ]]; then
  git_local_environment=$(env -i PATH="${PATH:-/usr/bin:/bin}" LANG=C git rev-parse --local-env-vars)
  while IFS= read -r name; do
    [[ -z $name ]] || unset "$name"
  done <<<"$git_local_environment"
  unset git_local_environment name
  executing_fixture=$(readlink -f "$0")
  cd "$(git rev-parse --show-toplevel)"
  image=${JHW_DEPLOY_TEST_IMAGE:-jhw-notion-261-qa:node24}
  origin_revision=${JHW_HOST_WIRING_ORIGIN_REVISION:-68cd81d57c8924cc7dd7f01468e8b066003c0c29}
  candidate_revision=${JHW_HOST_WIRING_CANDIDATE_REVISION:-HEAD}
  include_worktree=${JHW_HOST_WIRING_INCLUDE_WORKTREE:-1}
  origin_contract=${JHW_HOST_WIRING_ORIGIN_CONTRACT:-6}
  status_contract=${JHW_HOST_WIRING_STATUS_CONTRACT:-6}
  expected_origin_release=${JHW_HOST_WIRING_EXPECTED_ORIGIN_RELEASE:-}
  expected_candidate_release=${JHW_HOST_WIRING_EXPECTED_CANDIDATE_RELEASE:-}
  scenario=${JHW_HOST_WIRING_SCENARIO:-deployment-readiness}
  [[ $include_worktree == 0 || $include_worktree == 1 ]]
  [[ $origin_contract =~ ^[567]$ && $status_contract =~ ^[567]$ ]]
  origin_commit=$(git rev-parse --verify "$origin_revision^{commit}")
  candidate_commit=$(git rev-parse --verify "$candidate_revision^{commit}")
  case "$scenario" in
    deployment-readiness) ;;
    issue-313-v6-to-v7)
      [[ $origin_commit == 68cd81d57c8924cc7dd7f01468e8b066003c0c29 ]]
      [[ $origin_contract == 6 && $status_contract == 6 ]]
      ;;
    issue-307-v5-to-v6)
      [[ $origin_commit == 54b2253dfa54490d6af442f6253bac318a0c5943 ]]
      [[ $candidate_commit == 68cd81d57c8924cc7dd7f01468e8b066003c0c29 ]]
      [[ $origin_contract == 5 && $status_contract == 6 ]]
      ;;
    issue-307-two-step)
      [[ $include_worktree == 0 && $origin_commit == 54b2253dfa54490d6af442f6253bac318a0c5943 ]]
      [[ $origin_contract == 5 && $status_contract == 6 ]]
      ;;
    *) exit 2 ;;
  esac
  bundle=$(mktemp -d)
  trap 'rm -r "$bundle"' EXIT
  if [[ $include_worktree == 1 ]]; then
    mkdir "$bundle/old" "$bundle/candidate"
    git archive "$origin_commit" | tar -x -C "$bundle/old"
    git archive "$candidate_commit" | tar -x -C "$bundle/candidate"
    git diff --binary "$candidate_commit" -- >"$bundle/candidate.patch"
    (cd "$bundle/candidate" && git apply --allow-empty --binary <"$bundle/candidate.patch")
    fixture=$bundle/candidate/scripts/test-host-wiring-transition.sh
    [[ -f $fixture ]]
    candidate_kind=worktree-preview
  else
    git bundle create --quiet "$bundle/repository.bundle" --all
    : >"$bundle/candidate.patch"
    fixture=$bundle/candidate-fixture.sh
    if git show "$candidate_commit:scripts/test-host-wiring-transition.sh" >"$fixture" 2>/dev/null &&
       grep -Fqx '# jhw-host-wiring-readiness-contract: 1' "$fixture"; then
      candidate_kind=committed
    else
      if [[ -n $expected_origin_release || -n $expected_candidate_release ]]; then
        printf 'candidate verifier unavailable for deployment evidence: candidate=%s\n' "$candidate_commit" >&2
        exit 1
      fi
      git show "HEAD:scripts/test-host-wiring-transition.sh" >"$fixture"
      grep -Fqx '# jhw-host-wiring-readiness-contract: 1' "$fixture"
      candidate_kind=historical-measurement
    fi
  fi
  if ! cmp -s "$fixture" "$executing_fixture"; then
    printf 'executing verifier differs from selected revision: candidate=%s kind=%s\n' \
      "$candidate_commit" "$candidate_kind" >&2
    exit 1
  fi
  patch_digest=$(sha256sum "$bundle/candidate.patch" | cut -d' ' -f1)
  printf 'host wiring transition inputs: origin=%s candidate=%s candidate_kind=%s worktree_patch_sha256=%s origin_contract=%s status_contract=%s\n' \
    "$origin_commit" "$candidate_commit" "$candidate_kind" "$patch_digest" "$origin_contract" "$status_contract"
  tar -C "$bundle" -cf - . | docker run --rm -i --read-only --cap-drop ALL --security-opt no-new-privileges \
    --pids-limit 256 --tmpfs /tmp:exec,mode=1777 --env JHW_HOST_WIRING_TRANSITION_INNER=1 \
    --env JHW_HOST_WIRING_ORIGIN_CONTRACT="$origin_contract" \
    --env JHW_HOST_WIRING_STATUS_CONTRACT="$status_contract" \
    --env JHW_HOST_WIRING_ORIGIN_COMMIT="$origin_commit" \
    --env JHW_HOST_WIRING_CANDIDATE_COMMIT="$candidate_commit" \
    --env JHW_HOST_WIRING_CANDIDATE_KIND="$candidate_kind" \
    --env JHW_HOST_WIRING_EXPECTED_ORIGIN_RELEASE="$expected_origin_release" \
    --env JHW_HOST_WIRING_EXPECTED_CANDIDATE_RELEASE="$expected_candidate_release" \
    --env JHW_HOST_WIRING_SCENARIO="$scenario" \
    --mount "type=bind,source=$fixture,target=/fixture.sh,readonly" \
    "$image" bash /fixture.sh
  result=${PIPESTATUS[1]}
  rm -r "$bundle"
  trap - EXIT
  exit "$result"
fi

[[ -f /.dockerenv && ! -S /var/run/docker.sock && $(id -u) -ne 0 ]]
trap 'rc=$?; printf "fixture failure: line=%s rc=%s command=%q\n" "$LINENO" "$rc" "$BASH_COMMAND" >&2' ERR
umask 022
scratch=$(mktemp -d)
export HOME="$scratch/home"
repo="$scratch/repo"
mkdir -m 700 "$HOME"
mkdir "$scratch/input"
tar -xf - -C "$scratch/input"
if [[ $JHW_HOST_WIRING_CANDIDATE_KIND == committed ||
      $JHW_HOST_WIRING_CANDIDATE_KIND == historical-measurement ]]; then
  git clone --quiet "$scratch/input/repository.bundle" "$repo"
  cd "$repo"
  old_commit=$JHW_HOST_WIRING_ORIGIN_COMMIT
  candidate_commit=$JHW_HOST_WIRING_CANDIDATE_COMMIT
  git checkout -q --detach "$old_commit"
else
  cp -a "$scratch/input/old" "$repo"
  cd "$repo"
  git init -q -b main
  git config user.email fixture@example.invalid
  git config user.name "Host wiring transition fixture"
  git add .
  git commit -qm 'old release'
  old_commit=$(git rev-parse HEAD)
  git rm -qr .
  cp -a "$scratch/input/candidate/." .
  git add .
  git commit -qm 'candidate implementation'
  candidate_commit=$(git rev-parse HEAD)
  git checkout -q --detach "$old_commit"
fi
git config user.email fixture@example.invalid
git config user.name "Host wiring transition fixture"
git clone --bare -q . "$scratch/origin.git"
git remote remove origin 2>/dev/null || true
git remote add origin "$scratch/origin.git"
git -C "$scratch/origin.git" fetch -q "$repo" "+$candidate_commit:refs/heads/main"

mkdir -p "$HOME/.local/bin" "$HOME/.claude" "$HOME/.codex" "$HOME/.gemini" "$HOME/.config/opencode"
write_host_contract() {
  case "$1" in
    5) commands='["unlock","preflight","portfolio status","task start","task child-start","task contract","task completion-ready","task promote","task status","task handoff","task finish","task recover","task assert-owner","board status","board acquire","board with"]' ;;
    6) commands='["unlock","preflight","portfolio status","task start","task child-start","task contract","task completion-ready","task promote","task status","task handoff","task finish","task recover","task assert-owner","board status","board acquire","board with","repository register"]' ;;
    7) commands='["unlock","preflight","portfolio status","task start","task child-start","task contract","task completion-ready","task promote","task status","task handoff","task finish","task recover","task assert-owner","board status","board acquire","board with","repository register","project register"]' ;;
    *) return 2 ;;
  esac
  printf '%s\n' '#!/bin/sh' \
    '[ "$#" -eq 1 ] && [ "$1" = --contract ] || exit 64' \
    "echo '{\"commands\":$commands,\"credential_policy\":\"secure-store-only\",\"name\":\"jhw-control-host\",\"version\":$1}'" \
    >"$HOME/.local/bin/jhw-control-host"
  chmod 755 "$HOME/.local/bin/jhw-control-host"
}
write_host_contract "$JHW_HOST_WIRING_ORIGIN_CONTRACT"
chmod 755 "$HOME/.local/bin/jhw-control-host"

release_id() { python3 -c 'import json,sys; print(json.load(sys.stdin)["releaseId"])'; }
initial=$(./install.sh --prepare)
old_release=$(release_id <<<"$initial")
[[ $old_release == r-"$old_commit"-* ]]
if [[ -n $JHW_HOST_WIRING_EXPECTED_ORIGIN_RELEASE ]]; then
  [[ $old_release == "$JHW_HOST_WIRING_EXPECTED_ORIGIN_RELEASE" ]] || {
    printf 'origin release mismatch: prepared=%s expected=%s\n' "$old_release" "$JHW_HOST_WIRING_EXPECTED_ORIGIN_RELEASE" >&2
    exit 1
  }
fi
printf 'host wiring prepared origin: origin_release=%s candidate_kind=%s\n' \
  "$old_release" "$JHW_HOST_WIRING_CANDIDATE_KIND"
./install.sh --activate "$old_release" >/dev/null
if [[ $JHW_HOST_WIRING_SCENARIO != issue-307-* ]]; then
  cp scripts/jhw-deploy.sh "$scratch/installed-driver.sh"
  chmod 700 "$scratch/installed-driver.sh"
fi

git checkout -q --detach "$candidate_commit"
if [[ $JHW_HOST_WIRING_SCENARIO == issue-307-* ]]; then
  cp scripts/jhw-deploy.sh "$scratch/installed-driver.sh"
  chmod 700 "$scratch/installed-driver.sh"
fi
candidate=$(./install.sh --prepare)
candidate_release=$(release_id <<<"$candidate")
[[ $candidate_release == r-"$candidate_commit"-* ]]
if [[ -n $JHW_HOST_WIRING_EXPECTED_CANDIDATE_RELEASE ]]; then
  [[ $candidate_release == "$JHW_HOST_WIRING_EXPECTED_CANDIDATE_RELEASE" ]] || {
    printf 'candidate release mismatch: prepared=%s expected=%s\n' "$candidate_release" "$JHW_HOST_WIRING_EXPECTED_CANDIDATE_RELEASE" >&2
    exit 1
  }
fi
printf 'host wiring prepared pair: origin_release=%s candidate_release=%s candidate_kind=%s\n' \
  "$old_release" "$candidate_release" "$JHW_HOST_WIRING_CANDIDATE_KIND"
write_host_contract "$JHW_HOST_WIRING_STATUS_CONTRACT"
emit_verdict() {
  if [[ $JHW_HOST_WIRING_CANDIDATE_KIND == committed &&
        -n $JHW_HOST_WIRING_EXPECTED_ORIGIN_RELEASE &&
        -n $JHW_HOST_WIRING_EXPECTED_CANDIDATE_RELEASE ]]; then
    if [[ $JHW_HOST_WIRING_SCENARIO == issue-313-v6-to-v7 ]]; then
      printf 'DEPLOY_TRANSITION_VERIFIED issue=313 origin_release=%s candidate_release=%s\n' \
        "$old_release" "$candidate_release"
    else
      printf 'DEPLOY_TRANSITION_VERIFIED scenario=%s origin_release=%s candidate_release=%s\n' \
        "$JHW_HOST_WIRING_SCENARIO" "$old_release" "$candidate_release"
    fi
  else
    printf 'DEPLOY_TRANSITION_MEASURED scenario=%s candidate_kind=%s deployment_verdict=not-issued\n' \
      "$JHW_HOST_WIRING_SCENARIO" "$JHW_HOST_WIRING_CANDIDATE_KIND"
  fi
}

set_nondefault_values() {
python3 - "$HOME" <<'PY'
import json, pathlib, re, sys
h=pathlib.Path(sys.argv[1])
c=h/'.codex/config.toml'; text=c.read_text()
text=re.sub(r'env_vars = \[(.*?)\]',lambda m:'env_vars = ["NOTION_API_KEY",'+m.group(1)+']',text,count=1)
c.write_text(text+'\n[mcp_servers.jhw-notion.env]\nNOTION_VERSION = "fixture-codex-secret-307"\n'
             +'\n[fixture_unrelated]\nkeep = "yes"\n')
g=h/'.gemini/settings.json'; value=json.loads(g.read_text())
value['mcpServers']['jhw-notion']['env']={'NOTION_API_KEY':'fixture-gemini-secret-307'}
value['fixtureUnrelated']={'keep':True}
g.write_text(json.dumps(value,indent=2)+'\n')
o=h/'.config/opencode/opencode.json'; value=json.loads(o.read_text())
value['mcp']['jhw-notion']['environment']={'NOTION_API_KEY':'fixture-opencode-secret-307'}
value['fixtureUnrelated']={'keep':True}
o.write_text(json.dumps(value,indent=2)+'\n')
claude=h/'.claude.json'; value=json.loads(claude.read_text())
value['fixtureUnrelated']={'keep':True}
claude.write_text(json.dumps(value,indent=2)+'\n')
PY
}
assert_no_secrets() {
  local pattern='fixture-(codex|gemini|opencode)-secret-307' rc=0
  [[ $(grep -Elr "$pattern" "$HOME/.codex/config.toml" "$HOME/.gemini/settings.json" \
    "$HOME/.config/opencode/opencode.json" | wc -l) -eq 3 ]]
  grep -ERq "$pattern" "$scratch"/*.log "$HOME/jhw-deploy-logs" || rc=$?
  [[ $rc -eq 1 ]]
}
config_digest() {
  sha256sum "$HOME/.codex/config.toml" "$HOME/.gemini/settings.json" \
    "$HOME/.config/opencode/opencode.json" "$HOME/.claude.json"
}
assert_status() {
  ./install.sh --status | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["releaseId"]==sys.argv[1]; assert d["recoveryPending"]==0; assert d["inventory"]["clear"] and d["inventory"]["uncertain"]==0' "$1"
}
assert_links() {
  [[ $(readlink -f "$HOME/.claude/commands/jhw") == "$repo/.jhw-runtime/releases/$1/skills/claude" ]]
  [[ $(readlink -f "$HOME/.codex/skills/jhw-task") == "$repo/.jhw-runtime/releases/$1/skills/codex/jhw-task" ]]
  [[ $(readlink -f "$HOME/.gemini/commands/jhw") == "$repo/.jhw-runtime/releases/$1/skills/claude" ]]
  [[ $(readlink -f "$HOME/.config/opencode/skills/jhw") == "$repo/.jhw-runtime/releases/$1/skills/claude" ]]
}
run_driver() {
  printf 'y\ny\ny\ny\ny\n' | timeout 300 script -qec \
    'bash '"$scratch/installed-driver.sh"' --checkout "$PWD" --to '"${2:-origin/main}" /dev/null >"$1" 2>&1 || {
      local driver_rc=$?
      cat "$1" >&2
      return "$driver_rc"
    }
}
rollback_release() {
  local output rollback_rc=0
  output=$(./install.sh --rollback 2>&1) || rollback_rc=$?
  [[ $rollback_rc -eq 0 ]] || { printf '%s\n' "$output" >&2; return "$rollback_rc"; }
  assert_status "$old_release"
  assert_links "$old_release"
  [[ $(config_digest) == "$before" ]]
}
run_driver_release() {
  printf 'y\ny\ny\ny\ny\n' | timeout 300 script -qec \
    'bash '"$scratch/installed-driver.sh"' --checkout "$PWD" --release '"$candidate_release" /dev/null >"$1" 2>&1
}

if [[ $JHW_HOST_WIRING_SCENARIO == issue-307-two-step ]]; then
  # 54b2253에서 후보로 바로 가는 전환은 세션 종료 전에 거부되고, 68cd81d를 거치면 완료된다.
  set_nondefault_values
  before=$(config_digest)
  git checkout -q --detach "$old_commit"
  if run_driver "$scratch/direct.log" 2>/dev/null; then direct_rc=0; else direct_rc=$?; fi
  [[ $direct_rc -ne 0 ]]
  grep -Fq 'stopped_migration_required' "$scratch/direct.log"
  if grep -Fq '=== 1.' "$scratch/direct.log"; then exit 1; fi
  assert_status "$old_release"
  assert_links "$old_release"
  [[ $(config_digest) == "$before" ]]
  echo '바로 가는 전환의 세션 종료 전 거부 통과'
  for target in 68cd81d57c8924cc7dd7f01468e8b066003c0c29 origin/main; do
    run_driver "$scratch/step.${target//\//-}.log" "$target"
    grep -Fq 'host wiring 전환' "$scratch/step.${target//\//-}.log"
    grep -Fq '=== 배포 완료' "$scratch/step.${target//\//-}.log"
    release=$(basename "$(dirname "$(dirname "$(readlink -f "$HOME/.claude/commands/jhw")")")")
    [[ $release == r-"$(git rev-parse HEAD)"-* ]]
    assert_status "$release"
    assert_links "$release"
    [[ $(config_digest) == "$before" ]]
    printf '두 단계 전환 통과: %s\n' "$target"
  done
  [[ $release == "$candidate_release" ]]
  assert_no_secrets
  emit_verdict
  exit 0
fi

set +e
candidate_status=$(./install.sh --status "$candidate_release")
candidate_status_rc=$?
set -e
if [[ $candidate_status_rc -ne 0 ]]; then
  printf '%s\n' "$candidate_status" >&2
  exit "$candidate_status_rc"
fi
transition_kind=$(python3 -c '
import json, sys
status=json.load(sys.stdin)
assert status["candidate"]["releaseId"] == sys.argv[1]
assert status["candidate"]["mcpContractVerified"] is True
mode=status["candidate"]["activationMode"]
assert mode in ("compatible","stopped")
print("stopped-host" if mode == "stopped" and status["candidate"].get("hostWiringTransition") is True else mode)
' "$candidate_release" <<<"$candidate_status"
)
if [[ $JHW_HOST_WIRING_SCENARIO != deployment-readiness ]]; then
  [[ $transition_kind == stopped-host ]]
elif [[ $transition_kind != stopped-host ]]; then
  before_settings=$(sha256sum "$HOME/.codex/config.toml" "$HOME/.gemini/settings.json" \
    "$HOME/.config/opencode/opencode.json" "$HOME/.claude.json")
  before_hook=$(readlink "$HOME/.local/bin/jhw-control-hook")
  printf 'y\ny\ny\ny\ny\n' | timeout 300 script -qec \
    'bash '"$scratch/installed-driver.sh"' --checkout "$PWD" --release '"$candidate_release" /dev/null \
    >"$scratch/readiness.log" 2>&1 || { driver_rc=$?; cat "$scratch/readiness.log" >&2; exit "$driver_rc"; }
  [[ $(sha256sum "$HOME/.codex/config.toml" "$HOME/.gemini/settings.json" \
    "$HOME/.config/opencode/opencode.json" "$HOME/.claude.json") == "$before_settings" ]]
  [[ $(readlink "$HOME/.local/bin/jhw-control-hook") == "$before_hook" ]]
  ./install.sh --status | python3 -c '
import json,sys
status=json.load(sys.stdin)
assert status["releaseId"]==sys.argv[1]
assert status["recoveryPending"]==0
assert status["inventory"]["clear"] and status["inventory"]["uncertain"]==0
' "$candidate_release"
  [[ $(readlink -f "$HOME/.claude/commands/jhw") == "$repo/.jhw-runtime/releases/$candidate_release/skills/claude" ]]
  [[ $(readlink -f "$HOME/.codex/skills/jhw-task") == "$repo/.jhw-runtime/releases/$candidate_release/skills/codex/jhw-task" ]]
  grep -Fq '=== 배포 완료' "$scratch/readiness.log"
  printf 'deployment readiness happy path passed: mode=%s\n' "$transition_kind"
  emit_verdict
  exit 0
fi

hook="$HOME/.local/bin/jhw-control-hook"
mv "$hook" "$hook.saved"
ln -s /bin/true "$hook"
if broken_status=$(./install.sh --status "$candidate_release" 2>&1); then
  broken_status_rc=0
else
  broken_status_rc=$?
fi
unlink "$hook"
mv "$hook.saved" "$hook"
[[ $broken_status_rc -ne 0 ]]
grep -Fq 'DEPLOY_WIRING_FAILED' <<<"$broken_status"
./install.sh --status | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["releaseId"]==sys.argv[1]; assert d["recoveryPending"]==0' "$old_release"
echo '제어 훅 보존 근거 부족의 세션 종료 전 거부 통과'

before=$(config_digest)
run_driver "$scratch/default.log"
[[ $(config_digest) == "$before" ]]
assert_status "$candidate_release"
assert_links "$candidate_release"
grep -Fq '=== 배포 완료' "$scratch/default.log"
echo '기본 MCP 설정 대조 전환 통과'

rollback_release
set_nondefault_values
before=$(config_digest)
run_driver "$scratch/nondefault.log"
[[ $(config_digest) == "$before" ]]
assert_status "$candidate_release"
assert_links "$candidate_release"
grep -Fq 'host wiring 전환' "$scratch/nondefault.log"
grep -Fq 'Claude·Codex 세션을 지금 다시 시작해도 됩니다.' "$scratch/nondefault.log"
assert_no_secrets
echo '비기본 MCP 환경값 보존 전환 통과'

rollback_release
git mv install.sh install.real.sh
cat >install.sh <<'INJECT'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == --activate ]]; then
  node --input-type=module - "$2" <<'NODE'
import {runDeployment,wiringPhase} from './scripts/runtime-deploy.mjs';
const phaseRunner=async options=>{await wiringPhase(options);if(options.phase==='verify-host-transition')throw new Error('injected verify failure');};
try { await runDeployment({repositoryRoot:process.cwd(),home:process.env.HOME,procRoot:'/proc',environment:process.env,argv:['--activate',process.argv[2]],phaseRunner}); process.exitCode=70; }
catch { process.stdout.write('{"code":"DEPLOY_WIRING_FAILED","reason":"injected_verify_failure"}\n'); process.exitCode=71; }
NODE
  exit $?
fi
exec bash ./install.real.sh "$@"
INJECT
chmod 755 install.sh
git add install.sh install.real.sh
git commit -qm 'inject host transition verification failure'
if run_driver_release "$scratch/failure.log"; then failure_rc=0; else failure_rc=$?; fi
[[ $failure_rc -ne 0 && $(config_digest) == "$before" ]] || { cat "$scratch/failure.log"; exit 1; }
assert_status "$old_release"
assert_links "$old_release"
grep -Fq 'injected_verify_failure' "$scratch/failure.log" || { cat "$scratch/failure.log"; exit 1; }
grep -Fq 'live는 이전 release 그대로: 다른 세션 재개 가능' "$scratch/failure.log" || { cat "$scratch/failure.log"; exit 1; }
if grep -Fq '=== 배포 완료' "$scratch/failure.log"; then completed_rc=0; else completed_rc=$?; fi
[[ $completed_rc -eq 1 ]]
echo '검증 실패 주입의 이전 release·연결·설정 원복 판정 통과'

git checkout -q --detach "$candidate_commit"
node --input-type=module - "$candidate_release" <<'NODE'
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
const moduleUrl=pathToFileURL(process.cwd()+'/scripts/runtime-deploy.mjs').href;
const childSource=`import {runDeployment,wiringPhase} from ${JSON.stringify(moduleUrl)};
const phase=async options=>wiringPhase(options);
phase.observe=value=>{if(value.phase==='pointer_intent')process.exit(37)};
await runDeployment({repositoryRoot:process.cwd(),home:process.env.HOME,procRoot:'/proc',
environment:process.env,argv:['--activate',process.argv[1]],phaseRunner:phase});`;
const result=spawnSync(process.execPath,['--input-type=module','-e',childSource,process.argv[2]],
  {encoding:'utf8',timeout:120000,env:process.env});
if(result.status!==37)throw new Error(`interruption child status=${result.status} stderr=${result.stderr}`);
NODE
[[ $(config_digest) == "$before" ]]
./install.sh --status | python3 -c '
import json,sys
status=json.load(sys.stdin)
assert status["releaseId"]==sys.argv[1],status
assert status["recoveryPending"]==1,status
' "$old_release"
if CHECK_ONLY=1 bash "$scratch/installed-driver.sh" --checkout "$PWD" --to origin/main >"$scratch/interrupted.log" 2>&1; then
  interrupted_rc=0
else
  interrupted_rc=$?
fi
[[ $interrupted_rc -ne 0 ]]
if grep -Eq '재개 가능|다시 시작해도 됩니다' "$scratch/interrupted.log"; then resume_rc=0; else resume_rc=$?; fi
[[ $resume_rc -eq 1 ]]
grep -Eq '복구|recovery|후보 조회 실패|상태 확인' "$scratch/interrupted.log"
assert_no_secrets
echo 'pointer_intent 중단의 recoveryPending 및 세션 재개 보류 판정 통과'
emit_verdict
