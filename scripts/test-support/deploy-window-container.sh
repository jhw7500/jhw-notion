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
git add .
git commit -qm baseline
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
