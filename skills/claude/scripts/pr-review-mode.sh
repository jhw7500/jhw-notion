#!/usr/bin/env bash
JHW_REVIEW_REQUEST_LABEL='review:request'
JHW_REVIEW_SKIP_LABEL='review:skip'
JHW_REVIEW_REQUEST_COLOR='0E8A16'
JHW_REVIEW_SKIP_COLOR='BFDADC'
JHW_REVIEW_REQUEST_DESCRIPTION='Explicitly request AI review'
JHW_REVIEW_SKIP_DESCRIPTION='Explicitly skip AI review'

jhw_pr_review_mode_from_args() {
  local arg saw_review=0 saw_no_review=0
  for arg in "$@"; do
    case "$arg" in
      --review) saw_review=1 ;;
      --no-review) saw_no_review=1 ;;
    esac
  done
  (( saw_review == 0 || saw_no_review == 0 )) || {
    echo "--review and --no-review are mutually exclusive" >&2
    return 2
  }
  (( saw_review == 1 )) && { printf 'request\n'; return; }
  (( saw_no_review == 1 )) && { printf 'skip\n'; return; }
  printf 'auto\n'
}

jhw_pr_merge_ai_policy_from_args() {
  local arg mode saw_merge=0
  mode="$(jhw_pr_review_mode_from_args "$@")" || return
  for arg in "$@"; do
    [[ "$arg" == --merge ]] && saw_merge=1
  done
  (( saw_merge == 1 )) || { printf 'no-merge\n'; return; }
  printf '%s\n' "$mode"
}

jhw_pr_skip_merge_receipt() {
  printf '%s\n' 'AI review: explicitly skipped (--no-review; review:skip)'
}

jhw_pr_mode_wait_plan() {
  local mode="${1}" auto_enabled="${2}"
  case "$auto_enabled" in
    true|false) ;;
    *) echo "invalid review.auto value" >&2; return 2 ;;
  esac
  case "$mode" in
    request)
      printf '%s\n' managed-workflows apps ai-wait
      ;;
    skip) ;;
    auto)
      if [[ "$auto_enabled" == true ]]; then
        printf '%s\n' event-workflows apps ai-wait
      fi
      ;;
    *) echo "invalid review mode" >&2; return 2 ;;
  esac
  printf '%s\n' required-checks target-if-requested verify-current-head verify-mergeability
}

# GitHub refuses this lookup when the plan has no rulesets for a private repository, so no rule can apply there (#436).
# Only that exact answer reads as no rules; every other failure stays a failure.
jhw_pr_effective_branch_rules() {
  local encoded_base="${1}" rules
  if rules="$(LC_ALL=C gh api \
    "repos/$REPO_NWO/rules/branches/$encoded_base?per_page=100" --paginate --slurp)"; then
    printf '%s\n' "$rules"
    return 0
  fi
  node -e '
    const fs = require("node:fs");
    let pages;
    try { pages = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
    const answer = Array.isArray(pages) && pages.length === 1 ? pages[0] : null;
    process.exit(answer?.status === "403" && answer.message ===
      "Upgrade to GitHub Pro or make this repository public to enable this feature." ? 0 : 1);
  ' <<<"$rules" || return 1
  printf 'rulesets: not available for %s on its GitHub plan, so no rule applies\n' "$REPO_NWO" >&2
  printf '[[]]\n'
}

jhw_pr_base_has_no_required_checks() {
  local base_ref="${1}" encoded_base branch_json classic_empty effective_json effective_empty
  [[ "$REPO_NWO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 2
  [[ -n "$base_ref" && "$base_ref" != *$'\n'* && "$base_ref" != *$'\r'* ]] || return 2
  if encoded_base="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$base_ref")"; then
    [[ -n "$encoded_base" ]] || return 1
  else
    return 1
  fi
  if branch_json="$(LC_ALL=C gh api "repos/$REPO_NWO/branches/$encoded_base")"; then
    :
  else
    return 1
  fi
  if classic_empty="$(printf '%s' "$branch_json" | node -e '
    const fs = require("node:fs");
    const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    let branch;
    try { branch = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(2); }
    const policy = isObject(branch) && isObject(branch.protection)
      ? branch.protection.required_status_checks
      : null;
    if (!isObject(policy) || !Array.isArray(policy.contexts) || !Array.isArray(policy.checks)) {
      process.exit(2);
    }
    process.stdout.write(policy.contexts.length === 0 && policy.checks.length === 0 ? "true" : "false");
  ')"; then
    [[ "$classic_empty" == true ]] || return 1
  else
    return 1
  fi
  if effective_json="$(jhw_pr_effective_branch_rules "$encoded_base")"; then
    :
  else
    return 1
  fi
  if effective_empty="$(printf '%s' "$effective_json" | node -e '
    const fs = require("node:fs");
    const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    let pages;
    try { pages = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(2); }
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) process.exit(2);
    let empty = true;
    for (const rule of pages.flat()) {
      if (!isObject(rule) || typeof rule.type !== "string") process.exit(2);
      const key = rule.type === "required_status_checks"
        ? "required_status_checks"
        : rule.type === "workflows" ? "workflows" : null;
      if (key === null) continue;
      if (!isObject(rule.parameters) || !Array.isArray(rule.parameters[key])) process.exit(2);
      if (rule.parameters[key].length > 0) empty = false;
    }
    process.stdout.write(empty ? "true" : "false");
  ')"; then
    [[ "$effective_empty" == true ]] || return 1
  else
    return 1
  fi
}

jhw_pr_base_allows_atomic_direct_merge() {
  local base_ref="${1}" encoded_base branch_json effective_json classic_clear rules_clear merge_allowed
  [[ "$REPO_NWO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 2
  [[ -n "$base_ref" && "$base_ref" != *$'\n'* && "$base_ref" != *$'\r'* ]] || return 2
  if encoded_base="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$base_ref")"; then
    [[ -n "$encoded_base" ]] || return 1
  else
    return 1
  fi
  branch_json="$(LC_ALL=C gh api "repos/$REPO_NWO/branches/$encoded_base")" || return 1
  classic_clear="$(node -e '
    const fs = require("node:fs");
    let branch;
    try { branch = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(2); }
    if (!branch || typeof branch !== "object" || Array.isArray(branch) ||
        typeof branch.protected !== "boolean") process.exit(2);
    process.stdout.write(branch.protected ? "false" : "true");
  ' <<<"$branch_json")" || return 1
  [[ "$classic_clear" == true ]] || { printf 'false\n'; return; }
  effective_json="$(jhw_pr_effective_branch_rules "$encoded_base")" || return 1
  rules_clear="$(node -e '
    const fs = require("node:fs");
    const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    let pages;
    try { pages = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(2); }
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) process.exit(2);
    for (const rule of pages.flat()) {
      if (!isObject(rule) || typeof rule.type !== "string") process.exit(2);
    }
    process.stdout.write(pages.flat().length === 0 ? "true" : "false");
  ' <<<"$effective_json")" || return 1
  [[ "$rules_clear" == true ]] || { printf 'false\n'; return; }
  merge_allowed="$(gh repo view "$REPO_NWO" --json mergeCommitAllowed -q .mergeCommitAllowed)" || return 1
  case "$merge_allowed" in
    true) printf 'true\n' ;;
    false) printf 'false\n' ;;
    *) return 1 ;;
  esac
}

jhw_pr_origin_matches_repo() {
  local fetch_url push_url matches
  [[ "$REPO_NWO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 2
  fetch_url="$(git remote get-url --all origin)" || return 1
  push_url="$(git remote get-url --push --all origin)" || return 1
  [[ -n "$fetch_url" && "$fetch_url" != *$'\n'* && "$fetch_url" != *$'\r'* ]] || return 1
  [[ -n "$push_url" && "$push_url" != *$'\n'* && "$push_url" != *$'\r'* ]] || return 1
  matches="$(node -e '
    const fs = require("node:fs");
    const repo = process.argv[1];
    const urls = fs.readFileSync(0, "utf8").replace(/\n$/, "").split("\n");
    const normalize = (raw) => {
      let path = "";
      try {
        if (raw.startsWith("https://")) {
          const url = new URL(raw);
          if (url.hostname.toLowerCase() !== "github.com" || url.port || url.username || url.password) return "";
          path = url.pathname;
        } else {
          const scp = raw.match(/^git@github\.com:(.+)$/i);
          const ssh = raw.match(/^ssh:\/\/git@github\.com\/(.+)$/i);
          path = scp?.[1] || ssh?.[1] || "";
        }
      } catch { return ""; }
      return path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
    };
    const expected = repo.toLowerCase();
    process.stdout.write(urls.length === 2 && urls.every((url) => normalize(url) === expected)
      ? "true" : "false");
  ' "$REPO_NWO" <<<"$fetch_url"$'\n'"$push_url")" || return 1
  [[ "$matches" == true ]]
}

jhw_pr_push_reviewed_merge() {
  local pr="${1}" reviewed_head="${2}" reviewed_base_oid="${3}" base_ref="${4}"
  local head_ref merge_oid parents parent_base parent_head merged_raw merged_state merged_oid extra
  local attempt confirmed
  [[ "$pr" =~ ^[1-9][0-9]*$ ]] || return 2
  [[ "${PR:-}" == "$pr" ]] || return 2
  [[ "$reviewed_head" =~ ^[0-9a-f]{40}$ ]] || return 2
  [[ "$reviewed_base_oid" =~ ^[0-9a-f]{40}$ ]] || return 2
  git check-ref-format --branch "$base_ref" >/dev/null 2>&1 || return 2
  declare -F jhw_pr_verified_head_ref >/dev/null || {
    echo "jhw_pr_verified_head_ref is not loaded; source pr-round-contract.sh before merging" >&2
    return 1
  }
  head_ref="$(jhw_pr_verified_head_ref "$reviewed_head")" || return
  [[ "$head_ref" != "$base_ref" ]] || return 2
  jhw_pr_origin_matches_repo || {
    echo "origin does not match the reviewed GitHub repository" >&2
    return 1
  }
  merge_oid="$(git ls-remote --refs origin "refs/pull/$pr/merge")" || return 1
  [[ -n "$merge_oid" && "$merge_oid" != *$'\n'* && "$merge_oid" != *$'\r'* ]] || return 3
  IFS=$'\t' read -r merge_oid extra <<<"$merge_oid"
  [[ "$merge_oid" =~ ^[0-9a-f]{40}$ && "$extra" == "refs/pull/$pr/merge" ]] || return 3
  git fetch --no-tags --quiet origin "refs/pull/$pr/merge" || {
    echo "GitHub reviewed merge ref is unavailable" >&2
    return 3
  }
  parents="$(GIT_NO_REPLACE_OBJECTS=1 git show -s --format=%P "$merge_oid")" || return 1
  IFS=' ' read -r parent_base parent_head extra <<<"$parents"
  [[ "$parent_base" == "$reviewed_base_oid" && "$parent_head" == "$reviewed_head" && -z "$extra" ]] || {
    echo "GitHub merge ref does not match the reviewed head and base" >&2
    return 3
  }
  git push --atomic \
    "--force-with-lease=refs/heads/$base_ref:$reviewed_base_oid" \
    "--force-with-lease=refs/heads/$head_ref:$reviewed_head" \
    origin \
    "$merge_oid:refs/heads/$base_ref" \
    "$merge_oid:refs/heads/$head_ref" || {
      echo "reviewed head/base changed or atomic merge push was rejected" >&2
      return 3
    }
  JHW_PR_MERGE_COMMIT="$merge_oid"
  JHW_PR_BRANCH_DELETE_STATUS=RETAINED
  export JHW_PR_MERGE_COMMIT JHW_PR_BRANCH_DELETE_STATUS
  # A direct push does not make GitHub record the PR as merged; only MERGED with this exact commit completes it.
  confirmed=0
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if merged_raw="$(gh pr view "$pr" --repo "$REPO_NWO" --json state,mergeCommit \
      --jq '[.state, (.mergeCommit.oid // "")] | @tsv')"; then
      IFS=$'\t' read -r merged_state merged_oid extra <<<"$merged_raw"
      if [[ "$merged_state" == MERGED && "$merged_oid" == "$merge_oid" && -z "$extra" ]]; then
        confirmed=1
        break
      fi
      [[ "$merged_state" != MERGED ]] || break
    else
      merged_state=UNAVAILABLE
    fi
    if (( attempt < 10 )); then sleep 3; fi
  done
  if (( confirmed == 0 )); then
    echo "reviewed merge commit $merge_oid is on $base_ref, but PR #$pr is not confirmed as MERGED by GitHub (last state: ${merged_state:-UNKNOWN})" >&2
    echo "not reporting completion; head branch $head_ref was retained. Do not re-merge, re-push, or delete it; hand off to an operator" >&2
    return 4
  fi
  if [[ "$head_ref" =~ ^task/[0-9a-f]{12}- || "${JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK-}" == true ]]; then
    printf 'PR merged; head branch retained for completion evidence\n'
    return 0
  fi
  if git push "--force-with-lease=refs/heads/$head_ref:$merge_oid" \
    origin ":refs/heads/$head_ref"; then
    JHW_PR_BRANCH_DELETE_STATUS=DELETED
  else
    echo "PR merged; reviewed head branch cleanup was safely retained" >&2
  fi
}

# #326: a base without required checks is judged by the CI observed on the PR head. The first output line is the verdict
# (none, passed, pending or failed); the checks follow, deciding ones first. AI review workflows are listed as not
# judged, because the reviewer gate and its #200 exclusions decide them.
jhw_pr_observed_ci() {
  local pr="${1}" raw
  local no_checks_pattern="^no checks reported on the '.+' branch$"
  # gh exits 0 with --json even when checks failed or are pending, so only the bucket fields carry the result.
  if ! raw="$(LC_ALL=C gh pr checks "$pr" --repo "$REPO_NWO" --json name,workflow,event,bucket 2>&1)"; then
    if [[ "$raw" =~ $no_checks_pattern ]]; then printf 'none\n'; return 0; fi
    printf '%s\n' "$raw" >&2
    return 1
  fi
  node -e '
    const fs = require("node:fs");
    const reviewers = new Set(process.argv.slice(1));
    const order = ["fail", "cancel", "pending", "pass", "skipping"];
    const text = (value) => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ") || "-";
    let rows;
    try { rows = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(2); }
    if (!Array.isArray(rows)) process.exit(2);
    const checks = rows.map((row) => {
      if (![row?.name, row?.workflow, row?.event].every((value) => typeof value === "string") ||
          !order.includes(row?.bucket)) process.exit(2);
      return { ...row, judged: !reviewers.has(row.workflow) };
    }).sort((a, b) => Number(b.judged) - Number(a.judged) || order.indexOf(a.bucket) - order.indexOf(b.bucket));
    const found = new Set(checks.filter((check) => check.judged).map((check) => check.bucket));
    const verdict = found.has("fail") || found.has("cancel") ? "failed"
      : found.has("pending") ? "pending" : found.size > 0 ? "passed" : "none";
    process.stdout.write([verdict, ...checks.map((check) => [
      check.judged ? check.bucket : `not judged (${check.bucket})`,
      text(check.workflow), text(check.name), text(check.event),
    ].join("\t"))].join("\n") + "\n");
  ' "$(jhw_pr_workflow_name_for_file claude-code-review.yml)" \
    "$(jhw_pr_workflow_name_for_file gemini-auto-review.yml)" \
    "$(jhw_pr_workflow_name_for_file opencode-auto-review.yml)" <<<"$raw" || {
      printf 'unexpected PR check list: %s\n' "$raw" >&2
      return 1
    }
}

jhw_pr_wait_observed_ci() {
  local pr="${1}" attempts="${JHW_PR_CHECKS_ATTEMPTS:-160}" interval="${JHW_PR_CHECKS_INTERVAL:-15}"
  local attempt result='' verdict='' previous='' settled=0 summary
  # A result needs three equal reads, so fewer attempts could never pass.
  [[ "$attempts" =~ ^([3-9]|[1-9][0-9]{1,2})$ ]] || { echo "invalid JHW_PR_CHECKS_ATTEMPTS" >&2; return 2; }
  [[ "$interval" =~ ^(0|[1-9][0-9]?)$ ]] && (( interval <= 60 )) || { echo "invalid JHW_PR_CHECKS_INTERVAL" >&2; return 2; }
  for (( attempt = 1; ; attempt++ )); do
    result="$(jhw_pr_observed_ci "$pr")" || result=unreadable
    verdict="${result%%$'\n'*}"
    # A new run, a rerun or a dependent job registers a moment late, so only three equal reads in a row settle a result.
    if [[ "$verdict" == pending ]]; then settled=0
    elif [[ "$verdict" == "$previous" ]]; then settled=$(( settled + 1 ))
    else settled=1
    fi
    previous="$verdict"
    (( settled < 3 )) || break
    if (( attempt >= attempts )); then verdict=pending; break; fi
    sleep "$interval"
  done
  case "$verdict" in
    none) summary='none reported' ;;
    passed|failed) summary="$verdict" ;;
    pending) summary='not finished' ;;
    *) summary='could not be read' ;;
  esac
  printf 'observed PR checks (not required): %s\n' "$summary" >&2
  [[ "$result" != *$'\n'* ]] || printf '%s\n' "${result#*$'\n'}" >&2
  [[ "$verdict" == none || "$verdict" == passed ]]
}

jhw_pr_wait_required_checks() {
  local pr="${1}" expected_head="${2}" expected_base_oid="${3}"
  local actual_head base_ref actual_base actual_base_oid check_output check_status observed_checks observed_status
  # gh leaves out "required" when the head has no check at all; the base policy below decides both cases.
  local no_required_pattern="^no (required )?checks reported on the '.+' branch$"
  [[ "$REPO_NWO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 2
  [[ "$pr" =~ ^[1-9][0-9]*$ ]] || return 2
  [[ "$expected_head" =~ ^[0-9a-f]{40}$ ]] || return 2
  [[ "$expected_base_oid" =~ ^[0-9a-f]{40}$ ]] || return 2
  actual_head="$(gh pr view "$pr" --repo "$REPO_NWO" --json headRefOid -q .headRefOid)" || return 1
  [[ "$actual_head" == "$expected_head" ]] || return 3
  base_ref="$(gh pr view "$pr" --repo "$REPO_NWO" --json baseRefName -q .baseRefName)" || return 1
  [[ -n "$base_ref" ]] || return 1
  actual_base_oid="$(gh pr view "$pr" --repo "$REPO_NWO" --json baseRefOid -q .baseRefOid)" || return 1
  [[ "$actual_base_oid" == "$expected_base_oid" ]] || return 3
  if check_output="$(LC_ALL=C gh pr checks "$pr" --repo "$REPO_NWO" --required --watch --interval 10 2>&1)"; then
    check_status=0
  else
    check_status=$?
  fi
  if (( check_status != 0 )); then
    if (( check_status != 1 )) || [[ ! "$check_output" =~ $no_required_pattern ]]; then
      [[ -z "$check_output" ]] || printf '%s\n' "$check_output" >&2
      return 1
    fi
    if ! jhw_pr_base_has_no_required_checks "$base_ref"; then
      [[ -z "$check_output" ]] || printf '%s\n' "$check_output" >&2
      return 1
    fi
    if observed_checks="$(LC_ALL=C gh pr checks "$pr" --repo "$REPO_NWO" 2>&1)"; then
      observed_status=0
    else
      observed_status=$?
    fi
    printf 'required CI: none configured for %s\n' "$base_ref" >&2
    if [[ -n "$observed_checks" ]]; then
      printf 'observed PR checks (not required; gh exit %d):\n%s\n' "$observed_status" "$observed_checks" >&2
    else
      printf 'observed PR checks (not required): none reported\n' >&2
    fi
  elif [[ -n "$check_output" ]]; then
    printf 'required CI passed:\n%s\n' "$check_output" >&2
  else
    printf 'required CI passed\n' >&2
  fi
  actual_head="$(gh pr view "$pr" --repo "$REPO_NWO" --json headRefOid -q .headRefOid)" || return 1
  [[ "$actual_head" == "$expected_head" ]] || return 3
  actual_base="$(gh pr view "$pr" --repo "$REPO_NWO" --json baseRefName -q .baseRefName)" || return 1
  [[ "$actual_base" == "$base_ref" ]] || return 3
  actual_base_oid="$(gh pr view "$pr" --repo "$REPO_NWO" --json baseRefOid -q .baseRefOid)" || return 1
  [[ "$actual_base_oid" == "$expected_base_oid" ]] || return 3
}

jhw_pr_validate_review_status_rows() {
  local purpose="${1-}" expected="${ROUND_EXPECTED_REVIEWERS:-}"
  local reviewer row status expected_seen='' status_seen='' has_feedback=false
  (( $# >= 1 )) || return 2
  shift
  case "$purpose" in merge|autofix) ;; *) return 2 ;; esac
  [[ -n "$expected" ]] || { echo "no eligible PR reviewer was planned" >&2; return 1; }

  while IFS= read -r reviewer; do
    case "$reviewer" in codex|gemini-code-assist|claude|gemini|opencode) ;;
      *) echo "invalid expected PR reviewer" >&2; return 2 ;;
    esac
    if grep -Fqx -- "$reviewer" <<<"$expected_seen"; then
      echo "duplicate expected PR reviewer: $reviewer" >&2
      return 2
    fi
    [[ -z "$expected_seen" ]] || expected_seen+=$'\n'
    expected_seen+="$reviewer"
    if [[ "$reviewer" == gemini-code-assist ]] && ! jhw_pr_gemini_code_assist_enabled; then
      echo "Gemini Code Assist is policy_disabled" >&2
      return 1
    fi
  done <<<"$expected"

  (( $# > 0 )) || { echo "no PR reviewer status was recorded" >&2; return 1; }
  for row in "$@"; do
    if [[ "$row" =~ ^(codex|gemini-code-assist|claude|gemini|opencode)=(CLEAN|PENDING|FEEDBACK|FAILED|TRIGGER_FAILED|TIMEOUT|UNAVAILABLE)$ ]]; then
      reviewer="${BASH_REMATCH[1]}"
      status="${BASH_REMATCH[2]}"
    else
      echo "invalid named PR reviewer status" >&2
      return 2
    fi
    if ! grep -Fqx -- "$reviewer" <<<"$expected_seen"; then
      echo "unplanned PR reviewer status: $reviewer" >&2
      return 1
    fi
    if grep -Fqx -- "$reviewer" <<<"$status_seen"; then
      echo "duplicate PR reviewer status: $reviewer" >&2
      return 2
    fi
    [[ -z "$status_seen" ]] || status_seen+=$'\n'
    status_seen+="$reviewer"
    case "$status" in
      CLEAN) ;;
      FEEDBACK)
        if [[ "$purpose" == autofix ]]; then
          has_feedback=true
        else
          echo "PR reviewer is not CLEAN: $reviewer=$status" >&2
          return 1
        fi
        ;;
      PENDING|FAILED|TRIGGER_FAILED|TIMEOUT|UNAVAILABLE)
        echo "PR reviewer is not ready: $reviewer=$status" >&2
        return 1
        ;;
    esac
  done

  while IFS= read -r reviewer; do
    if ! grep -Fqx -- "$reviewer" <<<"$status_seen"; then
      echo "missing PR reviewer status: $reviewer" >&2
      return 1
    fi
  done <<<"$expected_seen"
  [[ "$purpose" != autofix || "$has_feedback" == true ]]
}

# #200: reasons that mean a workflow review could not run at all. Gemini's come from its run-bound
# provider-error artifact, OpenCode's from its run-bound sticky. Claude has none yet: its only
# infrastructure code is the catch-all provider_failure. Add a reviewer:reason pair here to allow it.
jhw_pr_unavailable_reason_allowed() {
  case "${1}:${2}" in
    gemini:provider_overloaded|gemini:provider_quota_exhausted|gemini:provider_timeout) ;;
    opencode:quota_exhausted|opencode:rate_limited) ;;
    *) return 1 ;;
  esac
}

jhw_pr_validate_round_exclusions() {
  local head="${1}" planned="${ROUND_PLANNED_REVIEWERS:-}" covered="${ROUND_EXPECTED_REVIEWERS:-}"
  local reviewer reason run_id run_attempt extra name raw='' dispatched='' found
  local id attempt run_name run_head created_at status conclusion event rid
  local run_statuses='^(completed|in_progress|queued|waiting|requested|pending)$'
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || return 2
  [[ -n "$planned" ]] || { echo "the round reviewer plan is missing" >&2; return 1; }
  if [[ -n "${ROUND_UNAVAILABLE_REVIEWERS:-}" ]]; then
    # Unit-separated, not @tsv: bash collapses consecutive tab delimiters, so an empty field shifts columns.
    raw="$(gh api "repos/$REPO_NWO/actions/runs?head_sha=$head&per_page=100" --paginate \
      --jq '.workflow_runs[] | [(.id | tostring), (.run_attempt | tostring), .name, .head_sha, .created_at, (.status // "null"), (.conclusion // "null"), .event] | join("\u001f")' 2>/dev/null)" ||
      { echo "the reviewed head's workflow runs could not be listed" >&2; return 1; }
    dispatched="$(gh api "repos/$REPO_NWO/actions/runs?event=workflow_dispatch&per_page=100" --paginate \
      --jq '.workflow_runs[] | [(.id | tostring), .name, (.status // "null"), (.conclusion // "null"), .event] | join("\u001f")' 2>/dev/null)" ||
      { echo "the workflow_dispatch runs could not be listed" >&2; return 1; }
  fi
  while IFS=$'\t' read -r reviewer reason run_id run_attempt extra; do
    [[ -n "$reviewer$reason$run_id$run_attempt$extra" ]] || continue
    if [[ ! "$run_id" =~ ^[1-9][0-9]*$ || ! "$run_attempt" =~ ^[1-9][0-9]*$ || -n "$extra" ]] ||
      ! jhw_pr_unavailable_reason_allowed "$reviewer" "$reason"; then
      echo "PR reviewer exclusion is not allowlisted: $reviewer" >&2
      return 1
    fi
    if grep -Fqx -- "$reviewer" <<<"$covered"; then
      echo "PR reviewer is both expected and excluded, or excluded twice: $reviewer" >&2
      return 1
    fi
    covered+=$'\n'"$reviewer"
    case "$reviewer" in
      claude) name='Claude Code Review' ;;
      gemini) name='Gemini Auto PR Review' ;;
      opencode) name='OpenCode Auto PR Review' ;;
    esac
    # The excluded run must still be the latest finished attempt of that workflow for this head.
    found=0
    while IFS=$'\x1f' read -r id attempt run_name run_head created_at status conclusion event extra; do
      [[ -n "$id$attempt$run_name$run_head$created_at$status$conclusion$event$extra" ]] || continue
      # Only this workflow's rows on this head are judged; the numeric ids before the name keep its column fixed.
      [[ "$run_name" == "$name" && "$run_head" == "$head" ]] || continue
      if [[ ! "$id" =~ ^[1-9][0-9]*$ || ! "$attempt" =~ ^[1-9][0-9]*$ || ! "$status" =~ $run_statuses ||
        -z "$event" || -n "$extra" ]]; then
        rid="${id//[^0-9]/}"
        echo "a malformed $name run row${rid:+ (run $rid)} is in the reviewed head listing" >&2
        return 1
      fi
      # The caller runs on every labeled event and skips its job when the label is not a review
      # request; such a run reviewed nothing.
      if (( id != run_id )) && [[ "$status" == completed && "$conclusion" == skipped ]]; then continue; fi
      if [[ "$status" != completed ]] || (( id > run_id )) ||
        { (( id == run_id )) && [[ "$attempt" != "$run_attempt" ]]; }; then
        echo "a newer or unfinished $name run exists for the reviewed head" >&2
        return 1
      fi
      if (( id == run_id )); then found=1; fi
    done <<<"$raw"
    (( found == 1 )) || { echo "the excluded $name run is not on the reviewed head" >&2; return 1; }
    # A force-review dispatch reviews the PR head but carries the dispatched ref's SHA, so the head
    # listing cannot show it. Dispatch runs do not name their PR, so any newer or unfinished one refuses.
    while IFS=$'\x1f' read -r id run_name status conclusion event extra; do
      [[ -n "$id$run_name$status$conclusion$event$extra" ]] || continue
      # Only this workflow's rows are judged. The event is checked after validation so a null event still refuses.
      [[ "$run_name" == "$name" ]] || continue
      if [[ ! "$id" =~ ^[1-9][0-9]*$ || ! "$status" =~ $run_statuses || -z "$event" || -n "$extra" ]]; then
        rid="${id//[^0-9]/}"
        echo "a malformed $name run row${rid:+ (run $rid)} is in the workflow_dispatch listing" >&2
        return 1
      fi
      [[ "$event" == workflow_dispatch ]] || continue
      # force_review=false skips the caller job, so that dispatch reviewed nothing.
      if (( id != run_id )) && [[ "$status" == completed && "$conclusion" == skipped ]]; then continue; fi
      if [[ "$status" != completed ]] || (( id > run_id )); then
        echo "a newer or unfinished $name dispatch run exists; dispatch runs do not name their PR, so it may be another PR's dispatch (recover with a commit that changes the diff, by waiting if it is an older dispatch that has not finished, or with a manual merge decision)" >&2
        return 1
      fi
    done <<<"$dispatched"
  done <<<"${ROUND_UNAVAILABLE_REVIEWERS:-}"
  if [[ "$(sed '/^$/d' <<<"$planned" | LC_ALL=C sort)" != "$(sed '/^$/d' <<<"$covered" | LC_ALL=C sort)" ]]; then
    echo "planned PR reviewers are not the expected plus excluded reviewers" >&2
    return 1
  fi
}

jhw_pr_post_exclusion_comment() {
  local pr="${1}" head="${2}" reviewer reason extra list='' lines='' actor marker endpoint existing body
  [[ "$pr" =~ ^[1-9][0-9]*$ && "$head" =~ ^[0-9a-f]{40}$ ]] || return 2
  [[ -n "${ROUND_UNAVAILABLE_REVIEWERS:-}" ]] || return 0
  # Reviewer names and allowlisted reason codes only: provider text never reaches this public comment.
  while IFS=$'\t' read -r reviewer reason extra; do
    [[ -n "$reviewer" ]] || continue
    jhw_pr_unavailable_reason_allowed "$reviewer" "$reason" || return 1
    list+="${list:+,}$reviewer:$reason"
    lines+=$'\n'"- \`$reviewer\`: \`$reason\`"
  done <<<"$ROUND_UNAVAILABLE_REVIEWERS"
  actor="$(gh api user --jq '.login' 2>/dev/null)" || return 1
  [[ "$actor" =~ ^[A-Za-z0-9-]+$ ]] || return 1
  marker="<!-- jhw-pr:review-exclusion head=$head excluded=$list -->"
  endpoint="repos/$REPO_NWO/issues/$pr/comments?per_page=100"
  existing="$(gh api "$endpoint" --paginate \
    --jq ".[] | select(.user.login == \"$actor\" and ((.body // \"\") | contains(\"$marker\"))) | [.id, .created_at] | @tsv" 2>/dev/null)" || return 1
  [[ -z "$existing" ]] || return 0
  body="AI review gate for \`$head\` excluded reviewers whose review could not run:$lines

$marker"
  gh api "$endpoint" -X POST -f "body=$body" --jq '[.id, .created_at] | @tsv' >/dev/null 2>&1 || return 1
}

jhw_pr_merge_review_gate() {
  local policy="${1-}"
  (( $# >= 1 )) || return 2
  shift
  case "$policy" in
    skip)
      (( $# == 0 )) || { echo "skip merge gate received reviewer status" >&2; return 2; }
      return 0
      ;;
    request|auto=true)
      jhw_pr_validate_review_status_rows merge "$@" || return
      ;;
    auto=false)
      echo "AI review is disabled; use --no-review --merge to exempt the AI gate" >&2
      return 1
      ;;
    *) echo "invalid effective review policy" >&2; return 2 ;;
  esac
}

jhw_pr_merge_reviewed_head() {
  local pr="${1-}" reviewed_head="${2-}" reviewed_base_oid="${3-}" method="${4-}" policy="${5-}"
  local actual_base_ref actual_base_oid actual_head atomic_direct_allowed ci_status=0
  (( $# >= 5 )) || return 2
  [[ "$REPO_NWO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 2
  [[ "$pr" =~ ^[1-9][0-9]*$ ]] || return 2
  [[ "$reviewed_head" =~ ^[0-9a-f]{40}$ ]] || return 2
  [[ "$reviewed_base_oid" =~ ^[0-9a-f]{40}$ ]] || return 2
  case "${JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK-}" in
    ""|true|false) ;;
    *) echo "invalid JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK" >&2; return 2 ;;
  esac
  case "$method" in
    merge) ;;
    squash|rebase)
      echo "reviewed-base atomic merge supports merge commits only" >&2
      return 3
      ;;
    *) echo "unsupported merge method" >&2; return 2 ;;
  esac
  shift 5
  jhw_pr_merge_review_gate "$policy" "$@" || return
  if [[ "$policy" != skip ]]; then
    jhw_pr_validate_round_exclusions "$reviewed_head" || return
  fi
  actual_base_ref="$(gh pr view "$pr" --repo "$REPO_NWO" --json baseRefName -q .baseRefName)" || return 1
  [[ -n "$actual_base_ref" ]] || return 1
  actual_base_oid="$(gh pr view "$pr" --repo "$REPO_NWO" --json baseRefOid -q .baseRefOid)" || return 1
  [[ "$actual_base_oid" == "$reviewed_base_oid" ]] || {
    echo "PR base changed after review" >&2
    return 3
  }
  atomic_direct_allowed="$(jhw_pr_base_allows_atomic_direct_merge "$actual_base_ref")" || return
  [[ "$atomic_direct_allowed" == true ]] || {
    echo "protected, ruleset-managed, or merge-commit-disabled bases require a manual merge" >&2
    return 3
  }
  # Only a base without required checks gets here, so the CI observed on the head decides (#326).
  # This can wait, so every check of GitHub state is made, or made again, after it.
  jhw_pr_wait_observed_ci "$pr" || ci_status=$?
  if (( ci_status != 0 )); then
    actual_head="$(gh pr view "$pr" --repo "$REPO_NWO" --json headRefOid -q .headRefOid)" || return 1
    [[ "$actual_head" == "$reviewed_head" ]] || { echo "PR head changed after review" >&2; return 3; }
    return "$ci_status"
  fi
  [[ "$(gh pr view "$pr" --repo "$REPO_NWO" --json baseRefName -q .baseRefName)" == "$actual_base_ref" ]] || {
    echo "PR base changed after review" >&2
    return 3
  }
  actual_base_oid="$(gh pr view "$pr" --repo "$REPO_NWO" --json baseRefOid -q .baseRefOid)" || return 1
  [[ "$actual_base_oid" == "$reviewed_base_oid" ]] || {
    echo "PR base changed after review" >&2
    return 3
  }
  atomic_direct_allowed="$(jhw_pr_base_allows_atomic_direct_merge "$actual_base_ref")" || return
  [[ "$atomic_direct_allowed" == true ]] || {
    echo "the base no longer allows a direct merge" >&2
    return 3
  }
  local row
  for row in "$@"; do
    if [[ "$row" == codex=CLEAN ]]; then
      jhw_pr_verify_codex_merge_receipt "$pr" "$reviewed_head" "$reviewed_base_oid" || return 1
    fi
  done
  if [[ "$policy" != skip ]]; then
    jhw_pr_validate_round_exclusions "$reviewed_head" || return
    jhw_pr_post_exclusion_comment "$pr" "$reviewed_head" || {
      echo "the reviewer exclusion comment could not be posted" >&2
      return 1
    }
  fi
  jhw_pr_push_reviewed_merge "$pr" "$reviewed_head" "$reviewed_base_oid" "$actual_base_ref"
}

jhw_pr_reviewed_receipt() {
  local head="${1}"
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid reviewed head" >&2; return 2; }
  printf '%s\n' "- Reviewed: $head"
}

jhw_pr_max_rounds_from_args() {
  local value=5 saw=0
  while (( $# > 0 )); do
    case "${1}" in
      --max-rounds)
        (( saw == 0 && $# >= 2 )) || { echo "invalid --max-rounds" >&2; return 2; }
        saw=1
        value="${2}"
        shift 2
        continue
        ;;
      --max-rounds=*)
        (( saw == 0 )) || { echo "duplicate --max-rounds" >&2; return 2; }
        saw=1
        value="${1#--max-rounds=}"
        ;;
    esac
    shift
  done
  [[ "$value" =~ ^[1-9][0-9]*$ ]] || { echo "invalid --max-rounds" >&2; return 2; }
  printf '%s\n' "$value"
}

jhw_pr_app_review_authorization_from_args() {
  local value='' override_reason='' saw_approval=0 saw_override=0 saw_reason=0
  local app_reviewers='' saw_app_reviewers=0
  unset JHW_PR_APP_REVIEWERS
  JHW_PR_APP_REVIEW_APPROVAL=''
  JHW_PR_APP_REVIEW_OVERRIDE=''
  JHW_PR_APP_REVIEW_OVERRIDE_REASON=''
  while (( $# > 0 )); do
    case "${1}" in
      --app-reviewers)
        (( saw_app_reviewers == 0 && $# >= 2 )) || { echo "invalid --app-reviewers" >&2; return 2; }
        saw_app_reviewers=1; app_reviewers="${2}"; shift 2; continue ;;
      --app-reviewers=*)
        (( saw_app_reviewers == 0 )) || { echo "duplicate --app-reviewers" >&2; return 2; }
        saw_app_reviewers=1; app_reviewers="${1#--app-reviewers=}" ;;
      --approve-app-review)
        (( saw_approval == 0 && $# >= 2 )) || { echo "invalid --approve-app-review" >&2; return 2; }
        saw_approval=1; value="${2}"; shift 2; continue ;;
      --approve-app-review=*)
        (( saw_approval == 0 )) || { echo "duplicate --approve-app-review" >&2; return 2; }
        saw_approval=1; value="${1#--approve-app-review=}" ;;
      --override-app-review)
        (( saw_override == 0 && $# >= 2 )) || { echo "invalid --override-app-review" >&2; return 2; }
        saw_override=1; JHW_PR_APP_REVIEW_OVERRIDE="${2}"; shift 2; continue ;;
      --override-app-review=*)
        (( saw_override == 0 )) || { echo "duplicate --override-app-review" >&2; return 2; }
        saw_override=1; JHW_PR_APP_REVIEW_OVERRIDE="${1#--override-app-review=}" ;;
      --override-reason)
        (( saw_reason == 0 && $# >= 2 )) || { echo "invalid --override-reason" >&2; return 2; }
        saw_reason=1; override_reason="${2}"; shift 2; continue ;;
      --override-reason=*)
        (( saw_reason == 0 )) || { echo "duplicate --override-reason" >&2; return 2; }
        saw_reason=1; override_reason="${1#--override-reason=}" ;;
    esac
    shift
  done
  (( saw_approval == 0 || saw_override == 0 )) || {
    echo "App review approval and override are mutually exclusive" >&2
    return 2
  }
  (( saw_reason == 0 || saw_override == 1 )) || {
    echo "--override-reason requires --override-app-review" >&2
    return 2
  }
  if (( saw_approval == 1 )); then
    [[ "$value" =~ ^(codex|gemini-code-assist):app-review-approve-v1-[0-9a-f]{64}$ ]] || {
      echo "invalid --approve-app-review" >&2
      return 2
    }
    JHW_PR_APP_REVIEW_APPROVAL="$value"
  fi
  if (( saw_override == 1 )); then
    [[ "$JHW_PR_APP_REVIEW_OVERRIDE" =~ ^(codex|gemini-code-assist):app-review-override-v1-[0-9a-f]{64}$ ]] || {
      echo "invalid --override-app-review" >&2
      return 2
    }
    [[ -n "$override_reason" ]] || { echo "--override-reason is required" >&2; return 2; }
    JHW_PR_APP_REVIEW_OVERRIDE_REASON="$override_reason"
  fi
  if (( saw_app_reviewers == 1 )); then
    case "$app_reviewers" in
      none) JHW_PR_APP_REVIEWERS='' ;;
      codex) JHW_PR_APP_REVIEWERS=codex ;;
      gemini-code-assist|gemini-assist) JHW_PR_APP_REVIEWERS=gemini-code-assist ;;
      codex,gemini-code-assist|codex,gemini-assist|gemini-code-assist,codex|gemini-assist,codex)
        JHW_PR_APP_REVIEWERS=codex,gemini-code-assist ;;
      *) echo "invalid --app-reviewers value" >&2; return 2 ;;
    esac
    export JHW_PR_APP_REVIEWERS
  fi
  export JHW_PR_APP_REVIEW_APPROVAL JHW_PR_APP_REVIEW_OVERRIDE JHW_PR_APP_REVIEW_OVERRIDE_REASON
}

jhw_pr_repo_root() {
  local root="${JHW_PR_REPO_ROOT:-}"
  if [[ -z "$root" ]]; then
    root="$(git rev-parse --show-toplevel 2>/dev/null)" || {
      echo "Git repository root lookup failed" >&2
      return 1
    }
  fi
  [[ -n "$root" && "$root" != *$'\n'* && "$root" != *$'\r'* && -d "$root" ]] || {
    echo "invalid repository root" >&2
    return 2
  }
  root="$(cd -P -- "$root" 2>/dev/null && pwd -P)" || return 1
  printf '%s\n' "$root"
}

jhw_pr_resolve_target_command() {
  local root target_script
  if [[ -n "${TARGET_CMD:-}" ]]; then
    printf '%s\n' "$TARGET_CMD"
    return
  fi
  root="$(jhw_pr_repo_root)" || return
  target_script="$root/.jhw/ship-target.sh"
  [[ -f "$target_script" ]] || {
    echo "타겟 검증 명령을 지정하세요 (--target=<cmd> 또는 리포 루트의 .jhw/ship-target.sh)" >&2
    return 1
  }
  printf 'bash %q\n' "$target_script"
}

jhw_pr_global_auto_enabled() {
  local config_path="${1-}" root
  if [[ -z "$config_path" ]]; then
    root="$(jhw_pr_repo_root)" || return
    config_path="${JHW_PR_CONFIG_PATH:-$root/.github/workflow-config.yml}"
  fi
  if [[ ! -e "$config_path" ]]; then
    printf 'false\n'
    return
  fi
  [[ -f "$config_path" && ! -L "$config_path" ]] || {
    echo "workflow config must be a regular file" >&2
    return 2
  }
  node - "$config_path" <<'NODE'
const fs = require("node:fs");
const path = process.argv[2];
const fail = (message) => { process.stderr.write(message + "\n"); process.exit(2); };
let text;
try {
  text = fs.readFileSync(path, "utf8").replace(/^\uFEFF/, "");
} catch {
  fail("workflow config read failed");
}

let seenReview = false;
let inReview = false;
let childIndent = null;
let seenAuto = false;
let autoValue = null;
for (const rawLine of text.split(/\r?\n/)) {
  if (/\t/.test(rawLine.match(/^\s*/)?.[0] || "")) fail("workflow config tabs are unsupported");
  const trimmed = rawLine.trim();
  if (trimmed === "" || trimmed.startsWith("#")) continue;
  const indent = rawLine.length - rawLine.trimStart().length;
  if (indent === 0) {
    inReview = false;
    childIndent = null;
    const top = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:(.*)$/);
    if (!top) {
      if (/^["']review["']\s*:/.test(trimmed)) fail("quoted review key is unsupported");
      continue;
    }
    if (top[1] !== "review") continue;
    if (seenReview) fail("duplicate review key");
    seenReview = true;
    if (top[2].replace(/\s+#.*$/, "").trim() !== "") fail("inline review mapping is unsupported");
    inReview = true;
    continue;
  }
  if (!inReview) continue;
  if (childIndent === null) childIndent = indent;
  if (indent !== childIndent) continue;
  const child = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:(.*)$/);
  if (!child || child[1] !== "auto") continue;
  if (seenAuto) fail("duplicate review.auto key");
  seenAuto = true;
  const value = child[2].replace(/\s+#.*$/, "").trim();
  if (value !== "true" && value !== "false") fail("review.auto must be boolean");
  autoValue = value;
}
process.stdout.write((seenAuto ? autoValue : "false") + "\n");
NODE
}

jhw_pr_gemini_code_assist_enabled() {
  local root config_dir config
  root="$(jhw_pr_repo_root)" || return
  config_dir="$root/.gemini"
  config="$config_dir/config.yaml"
  [[ -d "$config_dir" && ! -L "$config_dir" && -f "$config" && ! -L "$config" ]] || return 1
  node - "$config" <<'NODE'
const fs = require("node:fs");
const text = fs.readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, "");
if (/[\u0000-\u0009\u000B-\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\uFEFF]/.test(text) ||
  /\r(?!\n)/.test(text)) process.exit(1);
const lines = text.split(/\r?\n/);
const parseEntry = (content) => {
  let match = content.match(/^([A-Za-z0-9_.-]+)\s*:(.*)$/);
  if (match) return { key: match[1], value: match[2], plain: true };
  match = content.match(/^("(?:[^"\\]|\\.)*")\s*:(.*)$/);
  if (match) {
    try { return { key: JSON.parse(match[1]), value: match[2], plain: false }; }
    catch { return null; }
  }
  match = content.match(/^'((?:[^']|'')*)'\s*:(.*)$/);
  if (match) return { key: match[1].replace(/''/g, "'"), value: match[2], plain: false };
  return null;
};
let inCodeReview = false;
let inPullRequestOpened = false;
let codeReviewSeen = false;
let pullRequestOpenedSeen = false;
let disable = null;
let openedReview = null;
let valid = true;
for (const raw of lines) {
  const line = raw.replace(/(^|\s+)#.*$/, "").trimEnd();
  if (line.trim() === "") continue;
  const leading = line.match(/^[ \t]*/)?.[0] || "";
  if (leading.includes("\t")) valid = false;
  const indent = leading.length;
  const content = line.slice(indent);
  const entry = parseEntry(content);
  if (!entry || !entry.plain) {
    valid = false;
    if (indent === 0) {
      inCodeReview = false;
      inPullRequestOpened = false;
    }
    continue;
  }
  if (indent === 0) {
    inPullRequestOpened = false;
    if (entry?.key === "code_review") {
      if (!entry.plain || content !== "code_review:" || codeReviewSeen) valid = false;
      codeReviewSeen = true;
      inCodeReview = entry.plain && content === "code_review:";
    } else {
      inCodeReview = false;
    }
    continue;
  }
  if (!inCodeReview) continue;
  if (indent <= 2) inPullRequestOpened = false;
  if (entry?.key === "disable") {
    const match = content.match(/^disable:\s*(true|false)\s*$/);
    if (!entry.plain || indent !== 2 || !match || disable !== null) valid = false;
    else disable = match[1] === "true";
    continue;
  }
  if (entry?.key === "pull_request_opened") {
    if (!entry.plain || indent !== 2 || content !== "pull_request_opened:" || pullRequestOpenedSeen) valid = false;
    pullRequestOpenedSeen = true;
    inPullRequestOpened = entry.plain && indent === 2 && content === "pull_request_opened:";
    continue;
  }
  if (entry?.key === "code_review") {
    const match = content.match(/^code_review:\s*(true|false)\s*$/);
    if (!entry.plain || !inPullRequestOpened || indent !== 4 || !match || openedReview !== null) valid = false;
    else openedReview = match[1] === "true";
    continue;
  }
}
process.exit(valid && codeReviewSeen && pullRequestOpenedSeen && disable === false && openedReview === false ? 0 : 1);
NODE
}

jhw_pr_select_app_canary() {
  local reviewer="${1}" source="${2}"
  case "$reviewer" in codex|gemini-code-assist) ;; *) return 2 ;; esac
  case "$source" in rest|graphql) ;; *) return 2 ;; esac
  node -e '
const fs = require("node:fs");
const [reviewer, source, repo] = process.argv.slice(1);
const encoded = fs.readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean);
const candidates = [];
for (const line of encoded) {
  if (line.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(line)) process.exit(1);
  const bytes = Buffer.from(line, "base64");
  if (bytes.toString("base64").replace(/=+$/, "") !== line.replace(/=+$/, "")) process.exit(1);
  try { candidates.push(JSON.parse(bytes.toString("utf8"))); }
  catch { process.exit(1); }
}
const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pullUrl = new RegExp(`^https://github\\.com/${escapedRepo}/pull/[1-9][0-9]*(?:#.*)?$`);
const runtimeFailureLine = /^(?:(?:(?:the|your|my|our|its)\s+)?(?:usage limits?|quota)(?:\s+(?:for|on)\s+(?:this|the|your)\s+account)?\s+(?:(?:has|had)\s+been\s+|(?:was|were|is|are)\s+)?(?:reached|hit|exceeded|exhausted)|(?:(?:you|i|we)(?:[\u0027’]ve)?\s+)(?:(?:have|has|had)\s+)?(?:reached|hit|exceeded)\s+(?:(?:the|your|my|our)\s+)?(?:usage limit|quota)|(?:the\s+)?(?:provider|connector|environment)\s+(?:(?:is|was|became)\s+)?(?:unavailable|failed|errored))[.!]?$/i;
const explicitFailureLine = /^(?:unable to (?:review|process)(?:\b.*)?|cannot review(?:\b.*)?|failed to (?:start|review)(?:\b.*)?|(?:(?:i|we|codex)\s+)?(?:could not|cannot|failed to|was unable to|unable to)\s+create\s+an?\s+environment(?:\s+.*)?|(?:the\s+)?connector\s+(?:(?:is|was|became|has)\s+)?(?:failure|error|unavailable|failed|errored|rejected)(?:\b.*)?)[.!]?$/i;
const hasCanaryFailure = (body) => String(body || "").split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean)
  .some((line) => runtimeFailureLine.test(line) || explicitFailureLine.test(line));
const accepted = reviewer === "codex"
  ? new Set(["chatgpt-codex-connector", "chatgpt-codex-connector[bot]"])
  : new Set(["gemini-code-assist[bot]"]);
const valid = candidates.filter((candidate) => {
  if (!accepted.has(candidate?.actor)) return false;
  if (candidate.kind === "reaction") {
    return candidate.content === "+1" &&
      (source === "rest" || pullUrl.test(candidate.url || ""));
  }
  return ["comment", "inline", "review"].includes(candidate.kind) &&
    pullUrl.test(candidate.url || "") && typeof candidate.body === "string" &&
    candidate.body.trim() !== "" && !hasCanaryFailure(candidate.body);
});
const identities = [...new Set(valid.map((candidate) => candidate.actor))];
if (identities.length > 1) process.exit(1);
if (identities.length === 0) process.exit(3);
process.stdout.write(identities[0] + "\n");
' "$reviewer" "$source" "$REPO_NWO"
}

jhw_pr_repo_has_app_canary() {
  local reviewer="${1}" issue_query inline_query request_query reaction_query
  local issue_raw inline_raw request_raw reaction_raw rest_raw review_raw app_actor status
  local request_id request_url extra owner repo_name
  case "$reviewer" in
    codex)
      issue_query='.[] | select((.user.login == "chatgpt-codex-connector" or .user.login == "chatgpt-codex-connector[bot]") and .user.type == "Bot") | {kind:"comment", actor:.user.login, url:.html_url, body:(.body // "")} | @base64'
      inline_query='.[] | select((.user.login == "chatgpt-codex-connector" or .user.login == "chatgpt-codex-connector[bot]") and .user.type == "Bot") | {kind:"inline", actor:.user.login, url:.html_url, body:(.body // "")} | @base64'
      request_query='.[] | select((.body // "") | test("<!-- jhw-pr:review-request reviewer=codex head=[0-9a-f]{40} base=[0-9a-f]{40} -->|<!-- jhw-pr:review-request reviewer=codex head=[0-9a-f]{40} -->|<!-- jhw-(pr|ship):codex-review round=[1-9][0-9]* head=[0-9a-f]{40} -->")) | [.id, .html_url] | @tsv'
      reaction_query='.[] | select((.user.login == "chatgpt-codex-connector" or .user.login == "chatgpt-codex-connector[bot]") and .user.type == "Bot" and .content == "+1") | {kind:"reaction", actor:.user.login, content:.content} | @base64'
      ;;
    gemini-code-assist)
      issue_query='.[] | select(.user.login == "gemini-code-assist[bot]" and .user.type == "Bot") | {kind:"comment", actor:.user.login, url:.html_url, body:(.body // "")} | @base64'
      inline_query='.[] | select(.user.login == "gemini-code-assist[bot]" and .user.type == "Bot") | {kind:"inline", actor:.user.login, url:.html_url, body:(.body // "")} | @base64'
      request_query='.[] | select((.body // "") | test("<!-- jhw-pr:review-request reviewer=gemini-code-assist head=[0-9a-f]{40} base=[0-9a-f]{40} -->|<!-- jhw-pr:review-request reviewer=gemini-code-assist head=[0-9a-f]{40} -->|<!-- jhw-pr:review-request reviewer=gemini-assist head=[0-9a-f]{40} base=[0-9a-f]{40} -->|<!-- jhw-pr:review-request reviewer=gemini-assist head=[0-9a-f]{40} -->")) | [.id, .html_url] | @tsv'
      reaction_query='.[] | select(.user.login == "gemini-code-assist[bot]" and .user.type == "Bot" and .content == "+1") | {kind:"reaction", actor:.user.login, content:.content} | @base64'
      ;;
    *) return 2 ;;
  esac
  jhw_pr_validate_context || return
  issue_raw="$(gh api "repos/$REPO_NWO/issues/comments?per_page=100" --paginate --jq "$issue_query" 2>/dev/null)" || return 1
  inline_raw="$(gh api "repos/$REPO_NWO/pulls/comments?per_page=100" --paginate --jq "$inline_query" 2>/dev/null)" || return 1
  request_raw="$(gh api "repos/$REPO_NWO/issues/comments?per_page=100" --paginate --jq "$request_query" 2>/dev/null)" || return 1
  reaction_raw=''
  while IFS=$'\t' read -r request_id request_url extra; do
    [[ -n "$request_id" ]] || continue
    [[ "$request_id" =~ ^[1-9][0-9]*$ && -z "$extra" ]] || return 1
    case "$request_url" in
      "https://github.com/$REPO_NWO/pull/"*"#issuecomment-"*) ;;
      *) continue ;;
    esac
    rest_raw="$(gh api "repos/$REPO_NWO/issues/comments/$request_id/reactions?per_page=100" \
      --paginate --jq "$reaction_query" 2>/dev/null)" || return 1
    if [[ -n "$rest_raw" ]]; then
      [[ -z "$reaction_raw" ]] || reaction_raw+=$'\n'
      reaction_raw+="$rest_raw"
    fi
  done <<<"$request_raw"
  rest_raw="$issue_raw"
  if [[ -n "$inline_raw" ]]; then
    [[ -z "$rest_raw" ]] || rest_raw+=$'\n'
    rest_raw+="$inline_raw"
  fi
  if [[ -n "$reaction_raw" ]]; then
    [[ -z "$rest_raw" ]] || rest_raw+=$'\n'
    rest_raw+="$reaction_raw"
  fi
  if app_actor="$(jhw_pr_select_app_canary "$reviewer" rest <<<"$rest_raw")"; then
    printf '%s\n' "$app_actor"
    return 0
  else
    status=$?
    (( status == 3 )) || return 1
  fi
  owner="${REPO_NWO%%/*}"
  repo_name="${REPO_NWO#*/}"
  review_raw="$(gh api graphql -f "owner=$owner" -f "name=$repo_name" -f query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(last:100){nodes{url reviews(last:100){nodes{author{__typename login} body url}} reactions(last:100,content:THUMBS_UP){nodes{content user{__typename login}}}}}}}' \
    --jq '.data.repository.pullRequests.nodes[] as $pr | (($pr.reviews.nodes[] | select(.author.__typename == "Bot") | {kind:"review", actor:(if (.author.login | endswith("[bot]")) then .author.login else (.author.login + "[bot]") end), body:(.body // ""), url:(.url // "")}), ($pr.reactions.nodes[] | select(.user.__typename == "Bot" and .content == "THUMBS_UP") | {kind:"reaction", actor:(if (.user.login | endswith("[bot]")) then .user.login else (.user.login + "[bot]") end), content:"+1", url:$pr.url})) | @base64' 2>/dev/null)" || return 1
  jhw_pr_select_app_canary "$reviewer" graphql <<<"$review_raw"
}

# jhw_pr_repo_has_app_canary returns 3 when it found no evidence. Any other failure means that the check itself did not work.
jhw_pr_discover_app_reviewers() {
  local name failed=0
  for name in codex gemini-code-assist; do
    [[ "$name" == codex ]] || jhw_pr_gemini_code_assist_enabled || continue
    if jhw_pr_repo_has_app_canary "$name" >/dev/null; then
      printf '%s\n' "$name"
    elif (( $? != 3 )); then
      echo "$name: canary_check_failed" >&2
      failed=1
    fi
  done
  return "$failed"
}

jhw_pr_workflow_enabled() {
  local workflow="${1}" config_path="${2-}" root
  case "$workflow" in
    claude-code-review|gemini-auto-review|opencode-auto-review) ;;
    *) return 2 ;;
  esac
  if [[ -z "$config_path" ]]; then
    root="$(jhw_pr_repo_root)" || return
    config_path="${JHW_PR_CONFIG_PATH:-$root/.github/workflow-config.yml}"
  fi
  [[ -f "$config_path" && ! -L "$config_path" ]] || { printf 'false\n'; return; }
  node - "$config_path" "$workflow" <<'NODE'
const fs = require("node:fs");
const [path, wanted] = process.argv.slice(2);
const fail = (message) => { process.stderr.write(message + "\n"); process.exit(2); };
let text;
try { text = fs.readFileSync(path, "utf8").replace(/^\uFEFF/, ""); }
catch { fail("workflow config read failed"); }
const entries = [];
for (const raw of text.split(/\r?\n/)) {
  if (/\t/.test(raw.match(/^\s*/)?.[0] || "")) fail("workflow config tabs are unsupported");
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("#")) continue;
  const match = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:(.*)$/);
  if (!match) continue;
  entries.push({
    indent: raw.length - raw.trimStart().length,
    key: match[1],
    value: match[2].replace(/\s+#.*$/, "").trim(),
  });
}
const roots = entries.filter((entry) => entry.indent === 0 && entry.key === "workflows");
if (roots.length > 1) fail("duplicate workflows key");
if (roots.length === 0 || roots[0].value !== "") { process.stdout.write("false\n"); process.exit(0); }
const rootIndex = entries.indexOf(roots[0]);
const afterRoot = entries.slice(rootIndex + 1);
const rootEnd = afterRoot.findIndex((entry) => entry.indent === 0);
const scope = rootEnd < 0 ? afterRoot : afterRoot.slice(0, rootEnd);
const workflowEntries = scope.filter((entry) => entry.key === wanted && entry.value === "");
if (workflowEntries.length > 1) fail("duplicate workflow key");
if (workflowEntries.length === 0) { process.stdout.write("false\n"); process.exit(0); }
const item = workflowEntries[0];
const itemIndex = scope.indexOf(item);
const afterItem = scope.slice(itemIndex + 1);
const itemEnd = afterItem.findIndex((entry) => entry.indent <= item.indent);
const itemScope = itemEnd < 0 ? afterItem : afterItem.slice(0, itemEnd);
const enabled = itemScope.filter((entry) => entry.indent > item.indent && entry.key === "enabled");
if (enabled.length > 1) fail("duplicate workflow enabled key");
if (enabled.length === 0) { process.stdout.write("false\n"); process.exit(0); }
if (enabled[0].value !== "true" && enabled[0].value !== "false") fail("workflow enabled must be boolean");
process.stdout.write(enabled[0].value + "\n");
NODE
}

jhw_pr_remote_workflow_contract() {
  local workflow="${1}" mode="${2}" content
  case "$workflow" in
    claude-code-review.yml|gemini-auto-review.yml|opencode-auto-review.yml) ;;
    *) return 2 ;;
  esac
  case "$mode" in auto|label) ;; *) return 2 ;; esac
  content="$(gh api "repos/$REPO_NWO/contents/.github/workflows/$workflow" 2>/dev/null)" || return 3
  printf '%s' "$content" | node -e '
const fs = require("node:fs");
const [workflow, mode] = process.argv.slice(1);
let value;
try { value = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
if (value?.type !== "file" || value?.path !== `.github/workflows/${workflow}` ||
    value?.encoding !== "base64" || typeof value?.content !== "string") process.exit(1);
const compact = value.content.replace(/\s+/g, "");
if (compact === "" || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) process.exit(1);
const bytes = Buffer.from(compact, "base64");
if (bytes.toString("base64").replace(/=+$/, "") !== compact.replace(/=+$/, "")) process.exit(1);
const lines = bytes.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
if (lines.some((line) => /^ *\t/.test(line))) process.exit(1);
const clean = (line) => line.replace(/\s+#.*$/, "").replace(/\s+$/, "");
const parseScalar = (input) => {
  const match = input.trim().match(/^(?:"([A-Za-z0-9_-]+)"|\x27([A-Za-z0-9_-]+)\x27|([A-Za-z0-9_-]+))$/);
  return match ? (match[1] || match[2] || match[3]) : null;
};
const parseFlowList = (input) => {
  const match = input.trim().match(/^\[([^\[\]{}]*)\]$/);
  if (!match) return null;
  if (match[1].trim() === "") return [];
  const result = [];
  for (const item of match[1].split(",")) {
    const parsed = parseScalar(item);
    if (parsed === null) return null;
    result.push(parsed);
  }
  return result;
};
const onEntries = [];
for (let index = 0; index < lines.length; index += 1) {
  const line = clean(lines[index]);
  if (/^(?:"on"|\x27on\x27)\s*:/.test(line)) process.exit(1);
  if (/^on\s*:/.test(line)) {
    const match = line.match(/^on\s*:\s*(.*)$/);
    if (!match) process.exit(1);
    onEntries.push({ index, value: match[1] });
  }
}
if (onEntries.length !== 1) process.exit(1);
const onEntry = onEntries[0];
if (onEntry.value !== "") process.exit(1);
let childIndent = null;
const events = [];
for (let index = onEntry.index + 1; index < lines.length; index += 1) {
  const line = clean(lines[index]);
  if (line.trim() === "") continue;
  const indentMatch = line.match(/^( +)/);
  if (!indentMatch) break;
  const indent = indentMatch[1].length;
  if (childIndent === null) childIndent = indent;
  if (indent !== childIndent) continue;
  const match = line.match(/^ +([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
  if (!match) process.exit(1);
  events.push({ index, indent, key: match[1], value: match[2] });
}
const targets = events.filter((event) => event.key === "pull_request");
if (targets.length !== 1) process.exit(1);
const target = targets[0];
const records = [];
for (let index = target.index + 1; index < lines.length; index += 1) {
  const line = clean(lines[index]);
  if (line.trim() === "") continue;
  const indent = line.match(/^ */)[0].length;
  if (indent <= target.indent) break;
  records.push({ index, indent, line });
}
const parseTypes = () => {
  if (target.value !== "") {
    if (records.length !== 0) process.exit(1);
    const match = target.value.match(/^\{\s*(?:"types"|\x27types\x27|types)\s*:\s*(\[[^\[\]{}]*\])\s*\}$/);
    const values = match ? parseFlowList(match[1]) : null;
    if (values === null) process.exit(1);
    return values;
  }
  if (records.length === 0) process.exit(1);
  const configIndent = Math.min(...records.map((record) => record.indent));
  const direct = records.filter((record) => record.indent === configIndent);
  if (direct.length !== 1) process.exit(1);
  const types = direct[0].line.trim().match(/^(?:"types"|\x27types\x27|types)\s*:\s*(.*)$/);
  if (!types) process.exit(1);
  if (types[1] !== "") {
    if (records.some((record) => record.indent > configIndent)) process.exit(1);
    const values = parseFlowList(types[1]);
    if (values === null) process.exit(1);
    return values;
  }
  const items = records.filter((record) => record.indent > configIndent);
  if (items.length === 0) process.exit(1);
  const itemIndent = Math.min(...items.map((record) => record.indent));
  if (items.some((record) => record.indent !== itemIndent)) process.exit(1);
  const values = [];
  for (const item of items) {
    const match = item.line.trim().match(/^-\s+(.+)$/);
    const parsed = match ? parseScalar(match[1]) : null;
    if (parsed === null) process.exit(1);
    values.push(parsed);
  }
  return values;
};
const types = parseTypes();
const required = ["opened", "synchronize", "ready_for_review"];
// A same-head request round starts only from the review:request labeled event (automation v1.64+ callers).
if (mode === "label") required.push("labeled");
process.exit(required.every((item) => types.includes(item)) ? 0 : 1);
' "$workflow" "$mode"
}

jhw_pr_workflow_metadata_contract() {
  local workflow="${1}" expected_name metadata
  case "$workflow" in
    claude-code-review.yml) expected_name='Claude Code Review' ;;
    gemini-auto-review.yml) expected_name='Gemini Auto PR Review' ;;
    opencode-auto-review.yml) expected_name='OpenCode Auto PR Review' ;;
    *) return 2 ;;
  esac
  metadata="$(gh api "repos/$REPO_NWO/actions/workflows/$workflow" 2>/dev/null)" || return 3
  printf '%s' "$metadata" | node -e '
const fs = require("node:fs");
const [workflow, expectedName] = process.argv.slice(1);
let value;
try { value = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
if (!value || Array.isArray(value) || typeof value !== "object" ||
    value.path !== `.github/workflows/${workflow}` || value.name !== expectedName ||
    typeof value.state !== "string") process.exit(1);
process.exit(value.state === "active" ? 0 : 4);
' "$workflow" "$expected_name"
}

jhw_pr_preflight_workflow() {
  local workflow="${1}" mode="${2}" root path enabled config_path workflow_key contract_status metadata_status
  case "$workflow" in
    claude-code-review.yml|gemini-auto-review.yml|opencode-auto-review.yml) ;;
    *) return 2 ;;
  esac
  case "$mode" in auto|label) ;; *) return 2 ;; esac
  root="$(jhw_pr_repo_root)" || return
  path="$root/.github/workflows/$workflow"
  workflow_key="${workflow%.yml}"
  config_path="${JHW_PR_CONFIG_PATH:-$root/.github/workflow-config.yml}"
  enabled="$(jhw_pr_workflow_enabled "$workflow_key" "$config_path")" || return
  if [[ "$enabled" != true ]]; then
    printf 'UNAVAILABLE\t%s\tworkflow_config_disabled\n' "$workflow"
    return 0
  fi
  if [[ ! -f "$path" || -L "$path" ]]; then
    printf 'UNAVAILABLE\t%s\tworkflow_file_unavailable\n' "$workflow"
    return 0
  fi
  if jhw_pr_workflow_metadata_contract "$workflow"; then
    :
  else
    metadata_status=$?
    case "$metadata_status" in
      1) printf 'UNAVAILABLE\t%s\tworkflow_identity_mismatch\n' "$workflow" ;;
      3) printf 'UNAVAILABLE\t%s\tworkflow_unavailable\n' "$workflow" ;;
      4) printf 'UNAVAILABLE\t%s\tworkflow_disabled\n' "$workflow" ;;
      *) return "$metadata_status" ;;
    esac
    return 0
  fi
  if jhw_pr_remote_workflow_contract "$workflow" "$mode"; then
    :
  else
    contract_status=$?
    case "$contract_status" in
      1) printf 'UNAVAILABLE\t%s\tworkflow_event_contract_unsupported\n' "$workflow" ;;
      3) printf 'UNAVAILABLE\t%s\tworkflow_event_contract_unavailable\n' "$workflow" ;;
      *) return "$contract_status" ;;
    esac
    return 0
  fi
  printf 'AVAILABLE\t%s\tverified\n' "$workflow"
}

jhw_pr_prepare_review_plan() {
  local mode="${1}" transport="${2-}" auto_enabled=false preflight_mode workflow row status name reason app_actor
  local app_reviewers="${JHW_PR_APP_REVIEWERS-codex,gemini-code-assist}"
  JHW_PR_AVAILABLE_WORKFLOWS=''
  JHW_PR_UNAVAILABLE_WORKFLOWS=''
  JHW_PR_ELIGIBLE_APPS=''
  JHW_PR_UNAVAILABLE_APPS=''
  JHW_PR_CODEX_APP_ACTOR=''
  case "$mode:$transport" in
    request:|request:pull_request) transport=pull_request ;;
    request:labeled) ;;
    auto:|auto:pull_request) transport=pull_request ;;
    skip:) transport=none ;;
    *) return 2 ;;
  esac
  preflight_mode=auto
  [[ "$transport" == labeled ]] && preflight_mode=label
  jhw_pr_validate_context || return
  if [[ "$mode" == auto ]]; then
    auto_enabled="$(jhw_pr_global_auto_enabled "${JHW_PR_CONFIG_PATH:-}")" || return
  elif [[ "$mode" == request ]]; then
    auto_enabled=true
  fi
  [[ "$mode" == request || ( "$mode" == auto && "$auto_enabled" == true ) ]] || return 0
  for workflow in claude-code-review.yml gemini-auto-review.yml opencode-auto-review.yml; do
    row="$(jhw_pr_preflight_workflow "$workflow" "$preflight_mode")" || return
    IFS=$'\t' read -r status name reason <<<"$row"
    [[ -n "$name" && -n "$reason" ]] || return 1
    case "$status" in
      AVAILABLE)
        [[ -z "$JHW_PR_AVAILABLE_WORKFLOWS" ]] || JHW_PR_AVAILABLE_WORKFLOWS+=$'\n'
        JHW_PR_AVAILABLE_WORKFLOWS+="$name"
        ;;
      UNAVAILABLE)
        [[ -z "$JHW_PR_UNAVAILABLE_WORKFLOWS" ]] || JHW_PR_UNAVAILABLE_WORKFLOWS+=$'\n'
        JHW_PR_UNAVAILABLE_WORKFLOWS+="$name"$'\t'"$reason"
        ;;
      *) return 1 ;;
    esac
  done
  for name in codex gemini-code-assist; do
    [[ ",$app_reviewers," == *",$name,"* ]] || continue
    reason=canary_unavailable
    if [[ "$name" == gemini-code-assist ]] && ! jhw_pr_gemini_code_assist_enabled; then
      reason=policy_disabled
    elif app_actor="$(jhw_pr_repo_has_app_canary "$name")"; then
      [[ -z "$JHW_PR_ELIGIBLE_APPS" ]] || JHW_PR_ELIGIBLE_APPS+=$'\n'
      JHW_PR_ELIGIBLE_APPS+="$name"
      if [[ "$name" == codex ]]; then
        JHW_PR_CODEX_APP_ACTOR="$app_actor"
      fi
      continue
    elif (( $? != 3 )); then
      reason=canary_check_failed
    fi
    [[ -z "$JHW_PR_UNAVAILABLE_APPS" ]] || JHW_PR_UNAVAILABLE_APPS+=$'\n'
    JHW_PR_UNAVAILABLE_APPS+="$name"$'\t'"$reason"
  done
  export JHW_PR_AVAILABLE_WORKFLOWS JHW_PR_UNAVAILABLE_WORKFLOWS
  export JHW_PR_ELIGIBLE_APPS JHW_PR_UNAVAILABLE_APPS JHW_PR_CODEX_APP_ACTOR
}

jhw_pr_select_expected_reviewers() {
  local requested='' name canonical available='' selected=''
  local -a selectors=()
  (( $# <= 1 )) || return 2
  if (( $# == 1 )); then
    requested="${1}"
    [[ -n "$requested" ]] || { echo "empty --reviewers value" >&2; return 2; }
  fi

  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    case "$name" in
      claude-code-review.yml) canonical=claude ;;
      gemini-auto-review.yml) canonical=gemini ;;
      opencode-auto-review.yml) canonical=opencode ;;
      *) echo "invalid preflighted workflow reviewer" >&2; return 2 ;;
    esac
    [[ -z "$available" ]] || available+=$'\n'
    available+="$canonical"
  done <<<"${JHW_PR_AVAILABLE_WORKFLOWS:-}"
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    case "$name" in codex|gemini-code-assist) canonical="$name" ;;
      *) echo "invalid eligible App reviewer" >&2; return 2 ;;
    esac
    if ! grep -Fqx -- "$canonical" <<<"$available"; then
      [[ -z "$available" ]] || available+=$'\n'
      available+="$canonical"
    fi
  done <<<"${JHW_PR_ELIGIBLE_APPS:-}"

  if (( $# == 0 )); then
    [[ -z "$available" ]] || printf '%s\n' "$available"
    return 0
  fi
  IFS=',' read -r -a selectors <<<"$requested"
  (( ${#selectors[@]} > 0 )) || return 2
  for name in "${selectors[@]}"; do
    [[ "$name" != gemini-assist ]] || name=gemini-code-assist
    case "$name" in codex|gemini-code-assist|claude|gemini|opencode) ;;
      *) echo "invalid --reviewers entry" >&2; return 2 ;;
    esac
    if grep -Fqx -- "$name" <<<"$selected"; then
      echo "duplicate --reviewers entry" >&2
      return 2
    fi
    [[ -z "$selected" ]] || selected+=$'\n'
    selected+="$name"
    if grep -Fqx -- "$name" <<<"$available"; then
      printf '%s\n' "$name"
    fi
  done
}

jhw_pr_validate_context() {
  [[ "${REPO_NWO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || {
    echo "invalid REPO_NWO" >&2
    return 2
  }
}

jhw_pr_require_write_permission() {
  local permission
  jhw_pr_validate_context || return
  permission="$(gh repo view "$REPO_NWO" --json viewerPermission -q .viewerPermission)" || return 1
  case "$permission" in
    ADMIN|MAINTAIN|WRITE) ;;
    *) echo "repository write permission required" >&2; return 1 ;;
  esac
}

jhw_pr_ensure_review_labels() {
  local labels
  jhw_pr_validate_context || return
  labels="$(gh label list --repo "$REPO_NWO" --limit 1000 --json name --jq '.[].name')" || return 1
  if ! grep -Fqx -- "$JHW_REVIEW_REQUEST_LABEL" <<<"$labels"; then
    gh label create "$JHW_REVIEW_REQUEST_LABEL" --repo "$REPO_NWO" \
      --color "$JHW_REVIEW_REQUEST_COLOR" --description "$JHW_REVIEW_REQUEST_DESCRIPTION" >/dev/null || return 1
  fi
  if ! grep -Fqx -- "$JHW_REVIEW_SKIP_LABEL" <<<"$labels"; then
    gh label create "$JHW_REVIEW_SKIP_LABEL" --repo "$REPO_NWO" \
      --color "$JHW_REVIEW_SKIP_COLOR" --description "$JHW_REVIEW_SKIP_DESCRIPTION" >/dev/null || return 1
  fi
}

jhw_pr_reconcile_review_labels() {
  local mode="${1}" refresh="${2-}" labels
  [[ "${PR:-}" =~ ^[1-9][0-9]*$ ]] || { echo "invalid PR" >&2; return 2; }
  case "$mode:$refresh" in request:|request:refresh|skip:|auto:) ;; *) echo "invalid label refresh" >&2; return 2 ;; esac
  labels="$(gh pr view "$PR" --repo "$REPO_NWO" --json labels --jq '.labels[].name')" || return 1
  case "$mode" in
    request)
      if grep -Fqx -- "$JHW_REVIEW_SKIP_LABEL" <<<"$labels"; then
        gh pr edit "$PR" --repo "$REPO_NWO" --remove-label "$JHW_REVIEW_SKIP_LABEL" >/dev/null || return 1
      fi
      if grep -Fqx -- "$JHW_REVIEW_REQUEST_LABEL" <<<"$labels"; then
        if [[ "$refresh" == refresh ]]; then
          gh pr edit "$PR" --repo "$REPO_NWO" --remove-label "$JHW_REVIEW_REQUEST_LABEL" >/dev/null || return 1
          gh pr edit "$PR" --repo "$REPO_NWO" --add-label "$JHW_REVIEW_REQUEST_LABEL" >/dev/null || {
            echo "review:request was removed but could not be re-added; rerun to restore it" >&2
            return 1
          }
        fi
      else
        gh pr edit "$PR" --repo "$REPO_NWO" --add-label "$JHW_REVIEW_REQUEST_LABEL" >/dev/null || return 1
      fi
      ;;
    skip)
      if grep -Fqx -- "$JHW_REVIEW_REQUEST_LABEL" <<<"$labels"; then
        gh pr edit "$PR" --repo "$REPO_NWO" --remove-label "$JHW_REVIEW_REQUEST_LABEL" >/dev/null || return 1
      fi
      if ! grep -Fqx -- "$JHW_REVIEW_SKIP_LABEL" <<<"$labels"; then
        gh pr edit "$PR" --repo "$REPO_NWO" --add-label "$JHW_REVIEW_SKIP_LABEL" >/dev/null || return 1
      fi
      ;;
    auto)
      if grep -Fqx -- "$JHW_REVIEW_REQUEST_LABEL" <<<"$labels"; then
        gh pr edit "$PR" --repo "$REPO_NWO" --remove-label "$JHW_REVIEW_REQUEST_LABEL" >/dev/null || return 1
      fi
      if grep -Fqx -- "$JHW_REVIEW_SKIP_LABEL" <<<"$labels"; then
        gh pr edit "$PR" --repo "$REPO_NWO" --remove-label "$JHW_REVIEW_SKIP_LABEL" >/dev/null || return 1
      fi
      ;;
    *) echo "invalid review mode" >&2; return 2 ;;
  esac
  return 0
}

jhw_pr_expected_base() {
  local base="${JHW_PR_BASE:-main}"
  [[ -n "$base" && "$base" != *$'\n'* && "$base" != *$'\r'* ]] || {
    echo "invalid PR base" >&2
    return 2
  }
  git check-ref-format --branch "$base" >/dev/null 2>&1 || {
    echo "invalid PR base" >&2
    return 2
  }
  printf '%s\n' "$base"
}

# rc 5: unmerged base commits changed shared workflow files, so a review round on this head would run stale pins.
jhw_pr_base_workflow_drift_gate() {
  local base_ref="${1}" local_head="${2}" listing tip ref merge_base changed path
  jhw_pr_validate_context || return
  [[ -n "$base_ref" && "$base_ref" != *$'\n'* && "$base_ref" != *$'\r'* ]] || { echo "invalid PR base" >&2; return 2; }
  git check-ref-format --branch "$base_ref" >/dev/null 2>&1 || { echo "invalid PR base" >&2; return 2; }
  [[ "$local_head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid local head" >&2; return 2; }
  listing="$(git ls-remote --refs origin "refs/heads/$base_ref")" || { echo "base tip lookup failed" >&2; return 1; }
  [[ -n "$listing" && "$listing" != *$'\n'* && "$listing" != *$'\r'* ]] || { echo "base tip lookup failed" >&2; return 1; }
  IFS=$'\t' read -r tip ref <<<"$listing"
  [[ "$tip" =~ ^[0-9a-f]{40}$ && "$ref" == "refs/heads/$base_ref" ]] || { echo "base tip lookup failed" >&2; return 1; }
  if ! git cat-file -e "$tip^{commit}" 2>/dev/null; then
    git fetch --no-tags --quiet origin "refs/heads/$base_ref" || { echo "base tip fetch failed" >&2; return 1; }
    git cat-file -e "$tip^{commit}" 2>/dev/null || { echo "base tip is unavailable after fetch" >&2; return 1; }
  fi
  merge_base="$(git merge-base "$local_head" "$tip")" || {
    if [[ "$(git rev-parse --is-shallow-repository 2>/dev/null)" == true ]]; then
      echo "base merge-base lookup failed in a shallow clone; run git fetch --unshallow origin and rerun" >&2
    else
      echo "base merge-base lookup failed" >&2
    fi
    return 1
  }
  [[ "$merge_base" =~ ^[0-9a-f]{40}$ ]] || { echo "base merge-base lookup failed" >&2; return 1; }
  [[ "$merge_base" != "$tip" ]] || return 0
  # :(top) anchors the pathspecs at the work tree root so a run from a subdirectory still sees the workflow files.
  # Plumbing diff-tree ignores porcelain diff config such as diff.relative, and GIT_LITERAL_PATHSPECS=0 keeps an
  # inherited literal-pathspec setting from turning :(top) into a literal path; either would empty the list.
  changed="$(GIT_LITERAL_PATHSPECS=0 git diff-tree -r --name-only "$merge_base" "$tip" -- ':(top).github/workflows' ':(top).github/workflow-config.yml')" || {
    echo "base workflow diff failed" >&2
    return 1
  }
  [[ -n "$changed" ]] || return 0
  {
    printf 'base %s has unmerged commits that change shared workflow files:\n' "$base_ref"
    while IFS= read -r path; do printf '  %s\n' "$path"; done <<<"$changed"
    printf 'rebase onto origin/%s before requesting review\n' "$base_ref"
  } >&2
  return 5
}

jhw_pr_validate_remote_head_wait() {
  local attempts="${JHW_PR_REMOTE_HEAD_ATTEMPTS:-10}" interval="${JHW_PR_REMOTE_HEAD_INTERVAL:-3}"
  # The digit-count check runs first so arithmetic never sees a value that could overflow.
  [[ "$attempts" =~ ^[1-9][0-9]{0,2}$ ]] && (( attempts <= 100 )) || { echo "invalid JHW_PR_REMOTE_HEAD_ATTEMPTS" >&2; return 2; }
  [[ "$interval" =~ ^(0|[1-9][0-9]?)$ ]] && (( interval <= 60 )) || { echo "invalid JHW_PR_REMOTE_HEAD_INTERVAL" >&2; return 2; }
}

jhw_pr_wait_remote_head() {
  local expected_head="${1}" attempts="${JHW_PR_REMOTE_HEAD_ATTEMPTS:-10}" interval="${JHW_PR_REMOTE_HEAD_INTERVAL:-3}"
  local attempt actual_head
  [[ "$expected_head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid expected head" >&2; return 2; }
  jhw_pr_validate_remote_head_wait || return
  # GitHub applies a push to the PR head asynchronously, so a failed or stale read means "not yet applied";
  # jhw_pr_verify_remote_policy gives the final verdict after exhaustion.
  for (( attempt = 1; attempt <= attempts; attempt++ )); do
    if actual_head="$(gh pr view "$PR" --repo "$REPO_NWO" --json headRefOid --jq .headRefOid)" &&
      [[ "$actual_head" == "$expected_head" ]]; then
      return 0
    fi
    if (( attempt < attempts )); then sleep "$interval"; fi
  done
  return 0
}

jhw_pr_verify_remote_policy() {
  local mode="${1}" expected_head="${2}" expected_base="${3}"
  local labels actual_head actual_base has_request=0 has_skip=0
  [[ "$expected_head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid expected head" >&2; return 2; }
  [[ -n "$expected_base" && "$expected_base" != *$'\n'* && "$expected_base" != *$'\r'* ]] || {
    echo "invalid expected base" >&2
    return 2
  }
  labels="$(gh pr view "$PR" --repo "$REPO_NWO" --json labels --jq '.labels[].name')" || return 1
  grep -Fqx -- "$JHW_REVIEW_REQUEST_LABEL" <<<"$labels" && has_request=1
  grep -Fqx -- "$JHW_REVIEW_SKIP_LABEL" <<<"$labels" && has_skip=1
  (( has_request == 0 || has_skip == 0 )) || { echo "conflicting review labels" >&2; return 1; }
  case "$mode" in
    request) (( has_request == 1 && has_skip == 0 )) || { echo "request policy verification failed" >&2; return 1; } ;;
    skip) (( has_request == 0 && has_skip == 1 )) || { echo "skip policy verification failed" >&2; return 1; } ;;
    auto) (( has_request == 0 && has_skip == 0 )) || { echo "auto policy verification failed" >&2; return 1; } ;;
    *) echo "invalid review mode" >&2; return 2 ;;
  esac
  actual_head="$(gh pr view "$PR" --repo "$REPO_NWO" --json headRefOid --jq .headRefOid)" || return 1
  [[ "$actual_head" == "$expected_head" ]] || { echo "remote PR head mismatch" >&2; return 1; }
  actual_base="$(gh pr view "$PR" --repo "$REPO_NWO" --json baseRefName --jq .baseRefName)" || return 1
  [[ "$actual_base" == "$expected_base" ]] || { echo "remote PR base mismatch" >&2; return 1; }
}

jhw_pr_workflow_name_for_file() {
  case "${1}" in
    claude-code-review.yml) printf '%s\n' 'Claude Code Review' ;;
    gemini-auto-review.yml) printf '%s\n' 'Gemini Auto PR Review' ;;
    opencode-auto-review.yml) printf '%s\n' 'OpenCode Auto PR Review' ;;
    *) return 2 ;;
  esac
}

jhw_pr_utc_now() {
  local now formatted
  now="${SHIP_NOW_EPOCH:-}"
  if [[ -z "$now" ]]; then
    now="$(date +%s 2>/dev/null)" || return 1
  fi
  [[ "$now" =~ ^[0-9]+$ ]] || return 1
  formatted="$(date -u -d "@$now" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null ||
    date -u -r "$now" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" || return 1
  [[ "$formatted" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || return 1
  printf '%s\n' "$formatted"
}

jhw_pr_mark_round_started() {
  ROUND_STARTED_AT="$(jhw_pr_utc_now)" || { echo "round start clock unavailable" >&2; return 1; }
  export ROUND_STARTED_AT
}

jhw_pr_mark_round_pushed() {
  ROUND_PUSHED_AT="$(jhw_pr_utc_now)" || { echo "round trigger clock unavailable" >&2; return 1; }
  export ROUND_PUSHED_AT
}

jhw_pr_capture_workflow_run_floors() {
  local head="${1}" workflows="${2}" workflow workflow_name raw
  local id attempt name run_head created_at status conclusion event extra floor
  local floors=''
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || return 2
  if [[ -z "$workflows" ]]; then
    JHW_PR_WORKFLOW_RUN_FLOORS=''
    export JHW_PR_WORKFLOW_RUN_FLOORS
    return 0
  fi
  raw="$(gh api "repos/$REPO_NWO/actions/runs?head_sha=$head&per_page=100" --paginate \
    --jq '.workflow_runs[] | [.id, .run_attempt, .name, .head_sha, .created_at, .status, (.conclusion // "null"), .event] | @tsv' 2>/dev/null)" || return 1
  while IFS= read -r workflow; do
    [[ -n "$workflow" ]] || continue
    workflow_name="$(jhw_pr_workflow_name_for_file "$workflow")" || return 2
    floor=0
    while IFS=$'\t' read -r id attempt name run_head created_at status conclusion event extra; do
      [[ "$name" == "$workflow_name" && "$run_head" == "$head" ]] || continue
      [[ "$id" =~ ^[1-9][0-9]*$ && "$attempt" =~ ^[1-9][0-9]*$ && -z "$extra" ]] || return 1
      (( id > floor )) && floor="$id"
    done <<<"$raw"
    [[ -z "$floors" ]] || floors+=$'\n'
    floors+="$workflow_name"$'\t'"$floor"
  done <<<"$workflows"
  JHW_PR_WORKFLOW_RUN_FLOORS="$floors"
  export JHW_PR_WORKFLOW_RUN_FLOORS
}

jhw_pr_workflow_run_floor() {
  local wanted="${1}" name floor extra found=0 selected=''
  while IFS=$'\t' read -r name floor extra; do
    [[ "$name" == "$wanted" ]] || continue
    [[ "$floor" =~ ^[0-9]+$ && -z "$extra" ]] || return 2
    (( found == 0 )) || return 2
    found=1
    selected="$floor"
  done <<<"${JHW_PR_WORKFLOW_RUN_FLOORS:-}"
  (( found == 1 )) || return 1
  printf '%s\n' "$selected"
}

JHW_PR_CHANGE_EVIDENCE_VALIDATOR_REF='0d97a63891ba4473a3a189eae643f8059b76eb56'
JHW_PR_CHANGE_EVIDENCE_VALIDATOR_ENDPOINT="repos/jhw7500/automation/contents/scripts/validate_change_evidence.py?ref=$JHW_PR_CHANGE_EVIDENCE_VALIDATOR_REF"

jhw_pr_validate_change_evidence_snapshot() {
  local body_snapshot="${1}" validator rc=0
  [[ -f "$body_snapshot" && ! -L "$body_snapshot" ]] || return 2
  validator="$(umask 077; mktemp "${TMPDIR:-/tmp}/jhw-change-evidence-validator.XXXXXX")" || return 2
  if [[ "${JHW_PR_BODY_CLEANUP_ACTIVE:-false}" == true ]]; then
    JHW_PR_ACTIVE_VALIDATOR_FILE="$validator"
  fi
  if ! gh api -H 'Accept: application/vnd.github.raw+json' \
    "$JHW_PR_CHANGE_EVIDENCE_VALIDATOR_ENDPOINT" >"$validator"; then
    echo "failed to fetch the pinned Change Evidence Contract validator" >&2
    rc=1
  elif ! python3 "$validator" --kind pull-request --path "$body_snapshot" \
    --expected-version v1 --format text >&2; then
    echo "PR body does not satisfy Change Evidence Contract v1" >&2
    rc=1
  fi
  rm -f -- "$validator" || return 2
  [[ "${JHW_PR_ACTIVE_VALIDATOR_FILE:-}" != "$validator" ]] || unset JHW_PR_ACTIVE_VALIDATOR_FILE
  return "$rc"
}

jhw_pr_snapshot_new_pr_body() {
  local source_file="${1}" snapshot rc=0
  unset JHW_PR_VALIDATED_BODY_FILE
  snapshot="$(umask 077; mktemp "${TMPDIR:-/tmp}/jhw-pr-body.XXXXXX")" || return 2
  if [[ "${JHW_PR_BODY_CLEANUP_ACTIVE:-false}" == true ]]; then
    JHW_PR_ACTIVE_BODY_SNAPSHOT="$snapshot"
  fi
  if ! python3 - "$source_file" "$snapshot" <<'PY'
import os
import stat
import sys

source_path, snapshot_path = sys.argv[1:]
if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_NONBLOCK"):
    raise SystemExit(2)
flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | os.O_NOFOLLOW | os.O_NONBLOCK
try:
    source_fd = os.open(source_path, flags)
except OSError:
    raise SystemExit(2)
try:
    before = os.fstat(source_fd)
    if not stat.S_ISREG(before.st_mode) or before.st_size > 65536:
        raise SystemExit(2)
    if before.st_uid != os.getuid() or stat.S_IMODE(before.st_mode) != 0o600:
        raise SystemExit(2)
    destination_flags = os.O_WRONLY | os.O_TRUNC | getattr(os, "O_CLOEXEC", 0) | os.O_NOFOLLOW
    destination_fd = os.open(snapshot_path, destination_flags)
    try:
        destination = os.fstat(destination_fd)
        if not stat.S_ISREG(destination.st_mode) or destination.st_uid != os.getuid():
            raise SystemExit(2)
        os.fchmod(destination_fd, 0o600)
        copied = 0
        while True:
            chunk = os.read(source_fd, 65536)
            if not chunk:
                break
            copied += len(chunk)
            if copied > 65536:
                raise SystemExit(2)
            view = memoryview(chunk)
            while view:
                written = os.write(destination_fd, view)
                view = view[written:]
        os.fsync(destination_fd)
    finally:
        os.close(destination_fd)
    after = os.fstat(source_fd)
    path_state = os.stat(source_path, follow_symlinks=False)
    identity = lambda value: (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)
    if identity(before) != identity(after) or identity(after) != identity(path_state):
        raise SystemExit(2)
finally:
    os.close(source_fd)
PY
  then
    echo "PR body source changed or failed private-file verification" >&2
    rc=2
  elif ! jhw_pr_validate_change_evidence_snapshot "$snapshot"; then
    rc=1
  fi
  if (( rc != 0 )); then
    rm -f -- "$snapshot" || return 2
    [[ "${JHW_PR_ACTIVE_BODY_SNAPSHOT:-}" != "$snapshot" ]] || unset JHW_PR_ACTIVE_BODY_SNAPSHOT
    return "$rc"
  fi
  JHW_PR_VALIDATED_BODY_FILE="$snapshot"
}

jhw_pr_preflight_new_pr_title() {
  [[ -n "${JHW_PR_TITLE:-}" && "$JHW_PR_TITLE" != *$'\n'* && "$JHW_PR_TITLE" != *$'\r'* ]] || {
    echo "set JHW_PR_TITLE to an explicit single-line PR title" >&2
    return 2
  }
  [[ -n "${JHW_PR_BODY_FILE:-}" ]] || {
    echo "set JHW_PR_BODY_FILE to a private Change Evidence Contract v1 body file" >&2
    return 2
  }
}

jhw_pr_validate_existing_pr_body() {
  local pr="${1}" body_file rc=0
  jhw_pr_body_cleanup_install || return 2
  if ! body_file="$(umask 077; mktemp "${TMPDIR:-/tmp}/jhw-pr-body.XXXXXX")"; then
    jhw_pr_body_cleanup_finish || return 2
    return 2
  fi
  JHW_PR_ACTIVE_BODY_SNAPSHOT="$body_file"
  if ! gh pr view "$pr" --repo "$REPO_NWO" --json body --jq .body >"$body_file"; then
    rc=1
  elif ! jhw_pr_validate_change_evidence_snapshot "$body_file"; then
    echo "existing PR body is legacy or invalid; update it with gh pr edit --body-file using the v1 fields before proceeding" >&2
    rc=1
  fi
  jhw_pr_body_cleanup_finish || return 2
  return "$rc"
}

jhw_pr_body_cleanup_all() {
  local path
  for path in "${JHW_PR_ACTIVE_VALIDATOR_FILE:-}" "${JHW_PR_ACTIVE_BODY_SNAPSHOT:-}"; do
    [[ -z "$path" ]] || rm -f -- "$path" || return 2
  done
  unset JHW_PR_ACTIVE_VALIDATOR_FILE JHW_PR_ACTIVE_BODY_SNAPSHOT JHW_PR_VALIDATED_BODY_FILE
}

jhw_pr_body_restore_traps() {
  local signal spec
  for signal in EXIT HUP INT TERM; do
    case "$signal" in
      EXIT) spec="${JHW_PR_BODY_PREV_EXIT_TRAP:-}" ;;
      HUP) spec="${JHW_PR_BODY_PREV_HUP_TRAP:-}" ;;
      INT) spec="${JHW_PR_BODY_PREV_INT_TRAP:-}" ;;
      TERM) spec="${JHW_PR_BODY_PREV_TERM_TRAP:-}" ;;
    esac
    if [[ -n "$spec" ]]; then
      [[ "$spec" == 'trap -- '* ]] || return 2
      eval "$spec"
    else
      trap - "$signal"
    fi
  done
}

jhw_pr_body_cleanup_on_exit() {
  local status="${1}" previous_spec="${JHW_PR_BODY_PREV_EXIT_TRAP:-}"
  jhw_pr_body_cleanup_all >/dev/null 2>&1 || true
  trap - EXIT HUP INT TERM
  JHW_PR_BODY_CLEANUP_ACTIVE=false
  if [[ -n "$previous_spec" ]]; then
    ( eval "$previous_spec"; exit "$status" ) || true
  fi
  exit "$status"
}

jhw_pr_body_handle_signal() {
  local signal="${1}" status="${2}" previous_spec=''
  case "$signal" in
    HUP) previous_spec="${JHW_PR_BODY_PREV_HUP_TRAP:-}" ;;
    INT) previous_spec="${JHW_PR_BODY_PREV_INT_TRAP:-}" ;;
    TERM) previous_spec="${JHW_PR_BODY_PREV_TERM_TRAP:-}" ;;
    *) return 2 ;;
  esac
  jhw_pr_body_cleanup_all >/dev/null 2>&1 || true
  jhw_pr_body_restore_traps >/dev/null 2>&1 || trap - EXIT HUP INT TERM
  JHW_PR_BODY_CLEANUP_ACTIVE=false
  [[ -z "$previous_spec" ]] || kill -s "$signal" "$$"
  exit "$status"
}

jhw_pr_body_cleanup_install() {
  [[ "${JHW_PR_BODY_CLEANUP_ACTIVE:-false}" == false ]] || return 2
  JHW_PR_BODY_PREV_EXIT_TRAP="$(trap -p EXIT)" || return 2
  JHW_PR_BODY_PREV_HUP_TRAP="$(trap -p HUP)" || return 2
  JHW_PR_BODY_PREV_INT_TRAP="$(trap -p INT)" || return 2
  JHW_PR_BODY_PREV_TERM_TRAP="$(trap -p TERM)" || return 2
  trap 'jhw_pr_body_cleanup_on_exit "$?"' EXIT
  trap 'jhw_pr_body_handle_signal HUP 129' HUP
  trap 'jhw_pr_body_handle_signal INT 130' INT
  trap 'jhw_pr_body_handle_signal TERM 143' TERM
  JHW_PR_BODY_CLEANUP_ACTIVE=true
}

jhw_pr_body_cleanup_finish() {
  local rc=0
  [[ "${JHW_PR_BODY_CLEANUP_ACTIVE:-false}" == true ]] || return 2
  jhw_pr_body_cleanup_all || rc=2
  jhw_pr_body_restore_traps || rc=2
  JHW_PR_BODY_CLEANUP_ACTIVE=false
  unset JHW_PR_BODY_PREV_EXIT_TRAP JHW_PR_BODY_PREV_HUP_TRAP
  unset JHW_PR_BODY_PREV_INT_TRAP JHW_PR_BODY_PREV_TERM_TRAP
  return "$rc"
}

jhw_pr_apply_new_pr_policy() {
  local mode="${1}" rc=0
  jhw_pr_preflight_new_pr_title || return
  jhw_pr_body_cleanup_install || return 2
  if jhw_pr_snapshot_new_pr_body "$JHW_PR_BODY_FILE"; then
    jhw_pr_apply_new_pr_policy_with_snapshot "$mode" "$JHW_PR_VALIDATED_BODY_FILE" || rc=$?
  else
    rc=$?
  fi
  jhw_pr_body_cleanup_finish || return 2
  return "$rc"
}

jhw_pr_apply_new_pr_policy_with_snapshot() {
  local mode="${1}" local_head actual_local_head draft expected_base workflow_trigger_event created_pr_url
  local body_snapshot="${2}" drift_gate=false
  case "$mode" in request|skip|auto) ;; *) echo "invalid review mode" >&2; return 2 ;; esac
  case "$mode" in
    request|auto) workflow_trigger_event=pull_request ;;
    skip) workflow_trigger_event='' ;;
  esac
  JHW_PR_WORKFLOW_TRIGGER_EVENT="$workflow_trigger_event"
  export JHW_PR_WORKFLOW_TRIGGER_EVENT
  expected_base="$(jhw_pr_expected_base)" || return
  jhw_pr_validate_remote_head_wait || return
  jhw_pr_require_write_permission || return
  case "$mode" in
    request) drift_gate=true ;;
    auto) drift_gate="$(jhw_pr_global_auto_enabled "${JHW_PR_CONFIG_PATH:-}")" || return ;;
  esac
  if [[ "$drift_gate" == true ]]; then
    local_head="$(git rev-parse HEAD)" || return 1
    jhw_pr_base_workflow_drift_gate "$expected_base" "$local_head" || return
  fi
  jhw_pr_prepare_review_plan "$mode" "$workflow_trigger_event" || return
  jhw_pr_ensure_review_labels || return
  local_head="$(git rev-parse HEAD)" || return 1
  [[ "$local_head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid local head" >&2; return 2; }
  jhw_pr_mark_round_started || return
  jhw_pr_capture_workflow_run_floors "$local_head" "${JHW_PR_AVAILABLE_WORKFLOWS:-}" || return
  git push -u origin HEAD || return 1
  actual_local_head="$(git rev-parse HEAD)" || return 1
  [[ "$actual_local_head" == "$local_head" ]] || { echo "local head changed during push" >&2; return 1; }
  created_pr_url="$(gh pr create --repo "$REPO_NWO" --base "$expected_base" --draft \
    --title "$JHW_PR_TITLE" --body-file "$body_snapshot")" || return 1
  PR="$(gh pr view "$created_pr_url" --repo "$REPO_NWO" --json number --jq .number)" || return 1
  [[ "$PR" =~ ^[1-9][0-9]*$ ]] || { echo "invalid created PR" >&2; return 1; }
  jhw_pr_reconcile_review_labels "$mode" || return
  jhw_pr_wait_remote_head "$local_head" || return
  jhw_pr_verify_remote_policy "$mode" "$local_head" "$expected_base" || return
  draft="$(gh pr view "$PR" --repo "$REPO_NWO" --json isDraft --jq .isDraft)" || return 1
  [[ "$draft" == true ]] || { echo "new PR left draft before policy verification" >&2; return 1; }
  gh pr ready "$PR" --repo "$REPO_NWO" >/dev/null || return 1
  jhw_pr_mark_round_pushed
}

# #440: the local branch may have another name than the PR's (a Task that continues an open PR), so the push names the
# PR's branch. #443: a fork's branch is not on origin, and any branch that takes its name or the local one is unrelated,
# so a fork PR has no push target here.
jhw_pr_existing_push_refspec() {
  local raw head_ref is_cross extra
  raw="$(gh pr view "$PR" --repo "$REPO_NWO" --json headRefName,isCrossRepository \
    --jq '[.headRefName, (.isCrossRepository | tostring)] | @tsv')" || return 1
  IFS=$'\t' read -r head_ref is_cross extra <<<"$raw"
  [[ "$is_cross" =~ ^(true|false)$ && -z "$extra" &&
    "$(git check-ref-format --branch "$head_ref" 2>/dev/null)" == "$head_ref" ]] || {
    echo "invalid PR head branch" >&2
    return 1
  }
  if [[ "$is_cross" == true ]]; then
    echo "PR #$PR is from a fork, so its commits are not pushed to origin; push them to the fork's branch yourself, then run this again" >&2
    return 1
  fi
  printf 'HEAD:refs/heads/%s\n' "$head_ref"
}

jhw_pr_apply_existing_pr_policy() {
  local mode="${1}" expected_local_head="${2}"
  local push_refspec=''
  local remote_head remote_base actual_local_head expected_base workflow_trigger_event draft label_refresh='' plan_transport auto_enabled
  local drift_gate=false
  case "$mode" in request|skip|auto) ;; *) echo "invalid review mode" >&2; return 2 ;; esac
  [[ "${PR:-}" =~ ^[1-9][0-9]*$ ]] || { echo "invalid PR" >&2; return 2; }
  [[ "$expected_local_head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid local head" >&2; return 2; }
  actual_local_head="$(git rev-parse HEAD)" || return 1
  [[ "$actual_local_head" == "$expected_local_head" ]] || { echo "local head changed before policy reconciliation" >&2; return 1; }
  expected_base="$(jhw_pr_expected_base)" || return
  jhw_pr_validate_remote_head_wait || return
  jhw_pr_validate_existing_pr_body "$PR" || return
  jhw_pr_require_write_permission || return
  remote_head="$(gh pr view "$PR" --repo "$REPO_NWO" --json headRefOid --jq .headRefOid)" || return 1
  [[ "$remote_head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid remote head" >&2; return 1; }
  remote_base="$(gh pr view "$PR" --repo "$REPO_NWO" --json baseRefName --jq .baseRefName)" || return 1
  [[ -n "$remote_base" ]] || { echo "invalid remote base" >&2; return 1; }
  draft="$(gh pr view "$PR" --repo "$REPO_NWO" --json isDraft --jq .isDraft)" || return 1
  case "$draft" in true|false) ;; *) echo "invalid PR draft state" >&2; return 1 ;; esac
  if [[ "$remote_head" != "$expected_local_head" ]]; then
    push_refspec="$(jhw_pr_existing_push_refspec)" || return
  fi
  case "$mode" in
    request|auto)
      workflow_trigger_event=pull_request
      if [[ "$draft" == false && "$remote_head" == "$expected_local_head" ]]; then
        if [[ "$mode" == auto ]]; then
          auto_enabled="$(jhw_pr_global_auto_enabled "${JHW_PR_CONFIG_PATH:-}")" || return
          if [[ "$auto_enabled" == true ]]; then
            echo "unchanged ready PR head emits no review event in auto mode; rerun with --review" >&2
            return 1
          fi
        else
          label_refresh=refresh
        fi
      fi
      ;;
    skip) workflow_trigger_event='' ;;
  esac
  JHW_PR_WORKFLOW_TRIGGER_EVENT="$workflow_trigger_event"
  export JHW_PR_WORKFLOW_TRIGGER_EVENT
  plan_transport="$workflow_trigger_event"
  [[ "$label_refresh" == refresh ]] && plan_transport=labeled
  case "$mode" in
    request) drift_gate=true ;;
    auto) drift_gate="$(jhw_pr_global_auto_enabled "${JHW_PR_CONFIG_PATH:-}")" || return ;;
  esac
  if [[ "$drift_gate" == true ]]; then
    jhw_pr_base_workflow_drift_gate "$expected_base" "$expected_local_head" || return
  fi
  jhw_pr_prepare_review_plan "$mode" "$plan_transport" || return
  jhw_pr_ensure_review_labels || return
  jhw_pr_mark_round_started || return
  jhw_pr_capture_workflow_run_floors "$expected_local_head" "${JHW_PR_AVAILABLE_WORKFLOWS:-}" || return
  if [[ "$remote_base" != "$expected_base" ]]; then
    gh pr edit "$PR" --repo "$REPO_NWO" --base "$expected_base" >/dev/null || return 1
    remote_base="$(gh pr view "$PR" --repo "$REPO_NWO" --json baseRefName --jq .baseRefName)" || return 1
    [[ "$remote_base" == "$expected_base" ]] || { echo "remote PR base reconciliation failed" >&2; return 1; }
    actual_local_head="$(git rev-parse HEAD)" || return 1
    [[ "$actual_local_head" == "$expected_local_head" ]] || { echo "local head changed during base reconciliation" >&2; return 1; }
    remote_head="$(gh pr view "$PR" --repo "$REPO_NWO" --json headRefOid --jq .headRefOid)" || return 1
    [[ "$remote_head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid remote head" >&2; return 1; }
  fi
  jhw_pr_reconcile_review_labels "$mode" "$label_refresh" || return
  jhw_pr_verify_remote_policy "$mode" "$remote_head" "$expected_base" || return
  if [[ "$remote_head" != "$expected_local_head" ]]; then
    # The head can also move during the base change above.
    [[ -n "$push_refspec" ]] || push_refspec="$(jhw_pr_existing_push_refspec)" || return
    git push -u origin "$push_refspec" || return 1
    actual_local_head="$(git rev-parse HEAD)" || return 1
    [[ "$actual_local_head" == "$expected_local_head" ]] || { echo "local head changed during push" >&2; return 1; }
    jhw_pr_wait_remote_head "$expected_local_head" || return
    jhw_pr_verify_remote_policy "$mode" "$expected_local_head" "$expected_base" || return
  fi
  if [[ "$draft" == true ]]; then
    gh pr ready "$PR" --repo "$REPO_NWO" >/dev/null || return 1
    draft="$(gh pr view "$PR" --repo "$REPO_NWO" --json isDraft --jq .isDraft)" || return 1
    [[ "$draft" == false ]] || { echo "existing PR remained draft" >&2; return 1; }
  fi
  jhw_pr_mark_round_pushed
}
