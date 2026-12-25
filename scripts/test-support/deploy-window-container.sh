#!/usr/bin/env bash
# Invoked by test-deploy-candidate-integration.sh in a private Docker PID namespace.
set -euo pipefail
[[ -f /.dockerenv && ! -S /var/run/docker.sock ]]
umask 022
scratch=$(mktemp -d)
export HOME="$scratch/home"
repo="$scratch/repo"
mkdir -m 700 "$HOME" "$repo"
cd "$repo"
tar -xf -
git init -q -b main
git config user.email fixture@example.invalid
git config user.name "Deployment fixture"
cat > mcp-server/src/tools/deploy-contract-fixture.ts <<'FIXTURE'
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export function registerDeployContractFixture(server: McpServer) {
  server.tool(
    "jhw_deploy_contract_fixture",
    "Deployment contract fixture",
    { project: z.string() },
    async () => ({ content: [{ type: "text" as const, text: "fixture" }] })
  );
}
FIXTURE
sed -i '/import { registerFetch }/a import { registerDeployContractFixture } from "./tools/deploy-contract-fixture.js";' mcp-server/src/server.ts
sed -i '/registerFetch(server);/a\  registerDeployContractFixture(server);' mcp-server/src/server.ts
git add .
git commit -qm baseline
baseline=$(git rev-parse HEAD)
git clone --bare --quiet . "$scratch/origin.git"
git remote add origin "$scratch/origin.git"

mkdir -p "$HOME/.local/bin"
mkdir -m 700 "$HOME/.claude" "$HOME/.codex"
cat > "$HOME/.local/bin/jhw-control-host" <<'HOST'
#!/bin/sh
[ "$#" -eq 1 ] && [ "$1" = "--contract" ] || exit 64
echo '{"commands":["unlock","preflight","portfolio status","task start","task child-start","task contract","task completion-ready","task promote","task status","task handoff","task finish","task recover","task assert-owner","board status","board acquire","board with"],"credential_policy":"secure-store-only","name":"jhw-control-host","version":5}'
HOST
chmod 755 "$HOME/.local/bin/jhw-control-host"
initial=$(./install.sh --prepare)
release=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["releaseId"])' <<< "$initial")
./install.sh --activate "$release"

# An existing Tool's input contract may not change during a rolling or stopped
# deployment. The candidate check must reject it before consumer shutdown.
sed -i 's/{ project: z.string() }/{ project: z.string().optional(), project_id: z.string().optional() }/' \
  mcp-server/src/tools/deploy-contract-fixture.ts
git add mcp-server/src/tools/deploy-contract-fixture.ts
git commit -qm 'break existing MCP contract'
breaking=$(git rev-parse HEAD)
git -C "$scratch/origin.git" fetch -q "$repo" "+$breaking:refs/heads/main"
git checkout -q --detach "$baseline"
breaking_log="$scratch/contract-breaking.log"
if printf 'y\ny\ny\n' | timeout 240 script -qec \
    'bash scripts/jhw-deploy.sh --checkout "$PWD" --to origin/main' /dev/null >"$breaking_log" 2>&1; then
  cat "$breaking_log"
  exit 1
fi
grep -Fq 'DEPLOY_COMPATIBILITY_MISMATCH' "$breaking_log" || {
  cat "$breaking_log"
  exit 1
}
grep -Fq 'jhw_deploy_contract_fixture' "$breaking_log" || {
  cat "$breaking_log"
  exit 1
}
if grep -Fq '=== 1. 살아 있는 consumer 확인' "$breaking_log"; then
  cat "$breaking_log"
  exit 1
fi
./install.sh --status | python3 -c '
import json, sys
status = json.load(sys.stdin)
assert status["releaseId"] == sys.argv[1]
assert status["recoveryPending"] == 0
' "$release"
echo '기존 MCP 도구 계약 변경의 세션 종료 전 거부 통과'

# Adding a new Tool leaves every existing contract intact and remains a
# compatible deployment. Exercise the real prepare and activation path.
git checkout -q --detach "$baseline"
sed -i '/^}$/i\  server.tool(\n    "jhw_deploy_contract_addition",\n    "Deployment contract addition fixture",\n    { project_id: z.string() },\n    async () => ({ content: [{ type: "text" as const, text: "addition" }] })\n  );' \
  mcp-server/src/tools/deploy-contract-fixture.ts
git add mcp-server/src/tools/deploy-contract-fixture.ts
git commit -qm 'add compatible MCP Tool'
addition=$(git rev-parse HEAD)
git -C "$scratch/origin.git" fetch -q "$repo" "+$addition:refs/heads/main"
git checkout -q --detach "$baseline"

# A call that died while registering leaves a record without its manifest. The real installer refuses it; the driver
# reports it, keeps live when the operator declines, and deploys after moving it aside. This image has no fuser, so the
# record is one that died before its lease was written; test-deploy-window-sessions.py covers records with a lease.
bootstrap=$(python3 -c 'import json; print(json.load(open(".jhw-runtime/current/manifest.json"))["bootstrapId"])')
"$HOME/.local/bin/jhw-control" preflight >/dev/null 2>&1 || true  # a real call creates the record directory and index
interrupted=".jhw-runtime/v2/invocations/$bootstrap/.creating.i-$(printf 'a%.0s' {1..32})"
mkdir -m 700 "$interrupted"
touch -d '20 minutes ago' "$interrupted"
declined_log="$scratch/interrupted-declined.log"
declined=0
printf 'y\ny\nn\n' | timeout 240 script -qec \
  'bash scripts/jhw-deploy.sh --checkout "$PWD" --to origin/main' /dev/null >"$declined_log" 2>&1 || declined=$?
if [[ $declined != 3 || ! -e $interrupted ]] || ! grep -Fq '1개 항목을 격리할까요' "$declined_log"; then
  cat "$declined_log"
  exit 1
fi
refused=$(./install.sh --activate-compatible "$(basename .jhw-runtime/releases/r-"$addition"-*)" 2>&1) && exit 1
grep -Fq 'DEPLOY_SESSION_INVALID' <<< "$refused" || { echo "$refused"; exit 1; }
./install.sh --status | python3 -c '
import json, sys
status = json.load(sys.stdin)
assert status["releaseId"] == sys.argv[1]
assert status["recoveryPending"] == 0
' "$release"
echo '끊긴 등록 기록의 설치기 거부와 격리 거절 시 live 유지 통과'

addition_log="$scratch/contract-addition.log"
printf 'y\ny\ny\n' | timeout 240 script -qec \
  'bash scripts/jhw-deploy.sh --checkout "$PWD" --to origin/main' /dev/null | tee "$addition_log"
grep -Fq '"code":"DEPLOY_COMPATIBLE_ACTIVATED"' "$addition_log" || {
  cat "$addition_log"
  exit 1
}
if grep -Fq '=== 1. 살아 있는 consumer 확인' "$addition_log"; then
  cat "$addition_log"
  exit 1
fi
./install.sh --status | python3 -c '
import json, sys
status = json.load(sys.stdin)
assert status["releaseId"].startswith("r-" + sys.argv[1] + "-")
assert status["recoveryPending"] == 0
' "$addition"
if [[ -e $interrupted || ! -d $(echo "$HOME"/jhw-deploy-quarantine/*/"${interrupted#.jhw-runtime/v2/}") ]]; then
  cat "$addition_log"
  exit 1
fi
echo '끊긴 등록 기록 격리 뒤 신규 MCP 도구 추가의 호환 활성화 통과'

exercise() {
  local file=$1 code=$2 previous target log
  previous=$(git rev-parse HEAD)
  printf '\n// deployment fixture\n' >> "$file"
  git add "$file"
  git commit -qm "exercise $code"
  target=$(git rev-parse HEAD)
  git -C "$scratch/origin.git" fetch -q "$repo" "+$target:refs/heads/main"
  git checkout -q --detach "$previous"
  log="$scratch/$code.log"
  printf 'y\ny\ny\n' | timeout 240 script -qec 'bash scripts/jhw-deploy.sh --checkout "$PWD" --to origin/main' /dev/null | tee "$log"
  grep -Fq '"code":"DEPLOY_PREPARED"' "$log"
  grep -Fq "\"code\":\"$code\"" "$log"
  if [[ $code = DEPLOY_ACTIVATED ]]; then
    grep -Fq '"code":"DEPLOY_BOOTSTRAP_REFRESHED"' "$log"
  fi
  [[ $(git rev-parse HEAD) = "$target" ]]
  ./install.sh --status | python3 -c '
import json, sys
status = json.load(sys.stdin)
assert status["releaseId"].startswith("r-" + sys.argv[1] + "-")
assert status["recoveryPending"] == 0
assert status["inventory"]["clear"] and status["inventory"]["uncertain"] == 0
' "$target"
}

exercise mcp-server/src/control/hook-adapter.ts DEPLOY_COMPATIBLE_ACTIVATED
exercise mcp-server/src/control/worktree.ts DEPLOY_ACTIVATED
