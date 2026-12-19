#!/usr/bin/env bash
set -euo pipefail

if [[ ${JHW_HOST_WIRING_TRANSITION_INNER:-0} != 1 ]]; then
  cd "$(git rev-parse --show-toplevel)"
  image=${JHW_DEPLOY_TEST_IMAGE:-jhw-notion-261-qa:node24}
  bundle=$(mktemp -d)
  trap 'rm -r "$bundle"' EXIT
  mkdir "$bundle/old" "$bundle/candidate"
  git archive 54b2253dfa54490d6af442f6253bac318a0c5943 | tar -x -C "$bundle/old"
  git archive HEAD | tar -x -C "$bundle/candidate"
  git diff --binary HEAD | (cd "$bundle/candidate" && git apply --allow-empty --binary)
  tar -C "$bundle" -cf - old candidate | docker run --rm -i --read-only --cap-drop ALL --security-opt no-new-privileges \
    --pids-limit 256 --tmpfs /tmp:exec,mode=1777 --env JHW_HOST_WIRING_TRANSITION_INNER=1 \
    --mount "type=bind,source=$PWD/scripts/test-host-wiring-transition.sh,target=/fixture.sh,readonly" \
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
git clone --bare -q . "$scratch/origin.git"
git remote remove origin 2>/dev/null || true
git remote add origin "$scratch/origin.git"
git -C "$scratch/origin.git" fetch -q "$repo" "+$candidate_commit:refs/heads/main"

mkdir -p "$HOME/.local/bin" "$HOME/.claude" "$HOME/.codex" "$HOME/.gemini" "$HOME/.config/opencode"
cat >"$HOME/.local/bin/jhw-control-host" <<'HOST_V5'
#!/bin/sh
[ "$#" -eq 1 ] && [ "$1" = --contract ] || exit 64
echo '{"commands":["unlock","preflight","portfolio status","task start","task child-start","task contract","task completion-ready","task promote","task status","task handoff","task finish","task recover","task assert-owner","board status","board acquire","board with"],"credential_policy":"secure-store-only","name":"jhw-control-host","version":5}'
HOST_V5
chmod 755 "$HOME/.local/bin/jhw-control-host"

release_id() { python3 -c 'import json,sys; print(json.load(sys.stdin)["releaseId"])'; }
initial=$(./install.sh --prepare)
old_release=$(release_id <<<"$initial")
./install.sh --activate "$old_release" >/dev/null

git checkout -q --detach "$candidate_commit"
candidate=$(./install.sh --prepare)
candidate_release=$(release_id <<<"$candidate")
cat >"$HOME/.local/bin/jhw-control-host" <<'HOST_V6'
#!/bin/sh
[ "$#" -eq 1 ] && [ "$1" = --contract ] || exit 64
echo '{"commands":["unlock","preflight","portfolio status","task start","task child-start","task contract","task completion-ready","task promote","task status","task handoff","task finish","task recover","task assert-owner","board status","board acquire","board with","repository register"],"credential_policy":"secure-store-only","name":"jhw-control-host","version":6}'
HOST_V6
chmod 755 "$HOME/.local/bin/jhw-control-host"

set +e
candidate_status=$(./install.sh --status "$candidate_release")
candidate_status_rc=$?
set -e
if [[ $candidate_status_rc -ne 0 ]]; then
  printf '%s\n' "$candidate_status" >&2
  exit "$candidate_status_rc"
fi
python3 -c '
import json, sys
status=json.load(sys.stdin)
assert status["candidate"]["releaseId"] == sys.argv[1]
assert status["candidate"]["activationMode"] == "stopped"
assert status["candidate"]["hostWiringTransition"] is True
assert status["candidate"]["mcpContractVerified"] is True
' "$candidate_release" <<<"$candidate_status"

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

config_digest() {
  sha256sum "$HOME/.codex/config.toml" "$HOME/.gemini/settings.json" \
    "$HOME/.config/opencode/opencode.json" "$HOME/.claude.json"
}
assert_status() {
  ./install.real.sh --status | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["releaseId"]==sys.argv[1]; assert d["recoveryPending"]==0; assert d["inventory"]["clear"] and d["inventory"]["uncertain"]==0' "$1"
}
assert_links() {
  [[ $(readlink -f "$HOME/.claude/commands/jhw") == "$repo/.jhw-runtime/releases/$1/skills/claude" ]]
  [[ $(readlink -f "$HOME/.codex/skills/jhw-task") == "$repo/.jhw-runtime/releases/$1/skills/codex/jhw-task" ]]
  [[ $(readlink -f "$HOME/.gemini/commands/jhw") == "$repo/.jhw-runtime/releases/$1/skills/claude" ]]
  [[ $(readlink -f "$HOME/.config/opencode/skills/jhw") == "$repo/.jhw-runtime/releases/$1/skills/claude" ]]
}
run_driver() {
  printf 'y\ny\ny\ny\ny\n' | timeout 300 script -qec \
    'bash scripts/jhw-deploy.sh --checkout "$PWD" --to origin/main' /dev/null >"$1" 2>&1
}
run_driver_release() {
  printf 'y\ny\ny\ny\ny\n' | timeout 300 script -qec \
    'bash scripts/jhw-deploy.sh --checkout "$PWD" --release '"$candidate_release" /dev/null >"$1" 2>&1
}

before=$(config_digest)
run_driver "$scratch/nondefault.log"
[[ $(config_digest) == "$before" ]]
mv install.sh install.real.sh
assert_status "$candidate_release"
assert_links "$candidate_release"
mv install.real.sh install.sh
grep -Fq 'host wiring 전환' "$scratch/nondefault.log"
grep -Fq 'Claude·Codex 세션을 지금 다시 시작해도 됩니다.' "$scratch/nondefault.log"
if grep -ERq 'fixture-(codex|gemini|opencode)-secret-307' "$scratch/nondefault.log" "$HOME/jhw-deploy-logs"; then
  secret_rc=0
else
  secret_rc=$?
fi
[[ $secret_rc -eq 1 ]]
echo '비기본 MCP 환경값 보존 전환 통과'

./install.sh --rollback >/dev/null
python3 - "$HOME" <<'PY'
import json, pathlib, re, sys
h=pathlib.Path(sys.argv[1]); c=h/'.codex/config.toml'
text=c.read_text().replace('"NOTION_API_KEY",','')
c.write_text(re.sub(r'\n\[mcp_servers\.jhw-notion\.env\]\nNOTION_VERSION = "fixture-codex-secret-307"\n','\n',text))
for file,keys,field in [(h/'.gemini/settings.json',('mcpServers','jhw-notion'),'env'),(h/'.config/opencode/opencode.json',('mcp','jhw-notion'),'environment')]:
 value=json.loads(file.read_text()); node=value
 for key in keys: node=node[key]
 node.pop(field,None); file.write_text(json.dumps(value,indent=2)+'\n')
PY
before=$(config_digest)
run_driver "$scratch/default.log"
[[ $(config_digest) == "$before" ]]
mv install.sh install.real.sh
assert_status "$candidate_release"
assert_links "$candidate_release"
mv install.real.sh install.sh
grep -Fq '=== 배포 완료' "$scratch/default.log"
echo '기본 MCP 설정 대조 전환 통과'

./install.sh --rollback >/dev/null
before=$(config_digest)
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
if CHECK_ONLY=1 bash scripts/jhw-deploy.sh --checkout "$PWD" --to origin/main >"$scratch/interrupted.log" 2>&1; then
  interrupted_rc=0
else
  interrupted_rc=$?
fi
[[ $interrupted_rc -ne 0 ]]
if grep -Eq '재개 가능|다시 시작해도 됩니다' "$scratch/interrupted.log"; then resume_rc=0; else resume_rc=$?; fi
[[ $resume_rc -eq 1 ]]
grep -Eq '복구|recovery|후보 조회 실패|상태 확인' "$scratch/interrupted.log"
echo 'pointer_intent 중단의 recoveryPending 및 세션 재개 보류 판정 통과'
