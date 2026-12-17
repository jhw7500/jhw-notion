#!/usr/bin/env bash
# Run from the review checkout. Only committed source and this fixture enter the container.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
image=${JHW_DEPLOY_TEST_IMAGE:-jhw-notion-261-qa:node24}
git archive HEAD | docker run --rm -i --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 256 --tmpfs /tmp:exec,mode=1777 \
  --mount "type=bind,source=$PWD/scripts/test-support/deploy-window-container.sh,target=/fixture.sh,readonly" \
  "$image" bash /fixture.sh
