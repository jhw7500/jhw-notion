#!/usr/bin/env bash
# Ask the named reviewers, and nobody else, to review an open PR, then wait for their answers.
# Run this file; do not source it:
#   bash pr-review-request.sh --repo <owner/repo> --pr <number> --reviewers codex,claude [--timeout <minutes>]
#     [--approve-app-review <reviewer>:<token>] [--override-app-review <reviewer>:<token> --override-reason <reason>]
# Exit codes: 0 every reviewer answered (read the answers; this is not an approval), 1 a reviewer did not answer,
# 2 wrong arguments, PR or checkout (if the PR is closed while waiting, what was already read is printed first),
# 3 the PR moved while waiting, 4 the App review budget stopped the request, 5 a tool or a GitHub call failed
# (lookup_failed on a line: it failed until the end of the wait; result_record_failed: Codex answered, but the
# answer could not be recorded on the PR).
set -u

stop() {
  printf 'STOP %s: %s\n' "${2}" "${3}" >&2
  exit "${1}"
}

repo='' pr='' reviewers='' timeout=20
authorization=()
while (( $# > 0 )); do
  case "${1}" in
    --repo|--pr|--reviewers|--timeout|--approve-app-review|--override-app-review|--override-reason) ;;
    *) stop 2 usage "unknown argument: ${1}" ;;
  esac
  (( $# >= 2 )) || stop 2 usage "${1} needs a value"
  case "${1}" in
    --repo) repo="${2}" ;;
    --pr) pr="${2}" ;;
    --reviewers) reviewers="${2}" ;;
    --timeout) timeout="${2}" ;;
    *) authorization+=("${1}" "${2}") ;;
  esac
  shift 2
done
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || stop 2 usage "--repo must be <owner/repo>"
[[ "$pr" =~ ^[1-9][0-9]*$ ]] || stop 2 usage "--pr must be a PR number"
[[ "$timeout" =~ ^[1-9][0-9]{0,2}$ ]] || stop 2 usage "--timeout must be 1 to 999 minutes"

# want_*: '' not requested, pending, or the final status.
want_codex='' want_claude=''
IFS=',' read -r -a names <<<"$reviewers"
for name in ${names[@]+"${names[@]}"}; do
  case "$name" in
    codex) [[ -z "$want_codex" ]] || stop 2 usage "duplicate reviewer: codex"; want_codex=pending ;;
    claude) [[ -z "$want_claude" ]] || stop 2 usage "duplicate reviewer: claude"; want_claude=pending ;;
    *) stop 2 usage "unsupported reviewer '$name'; use codex, claude or codex,claude" ;;
  esac
done
[[ -n "$want_codex$want_claude" ]] || stop 2 usage "--reviewers must name codex, claude or both"

# A leftover test clock or round file of the caller must not decide anything here.
unset SHIP_NOW_EPOCH SHIP_ROUND_STATE_FILE
REPO_NWO="$repo" PR="$pr" SHIP_TIMEOUT_MIN="$timeout"
export REPO_NWO PR SHIP_TIMEOUT_MIN

scripts="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)" || stop 5 contract_unavailable "the script directory is unreadable"
# shellcheck source=/dev/null
source "$scripts/pr-review-mode.sh" || stop 5 contract_unavailable "pr-review-mode.sh is not installed next to this file"

for tool in gh git node; do
  command -v "$tool" >/dev/null 2>&1 || stop 5 tool_missing "$tool is not on PATH"
done
# The shared checks need this syntax. Without this look an old node reads as "the reviewer is not installed".
node -e 'const o = { a: 1 }; process.exit(Object.hasOwn(o, "a") && (o?.b ?? 1) === 1 ? 0 : 1);' >/dev/null 2>&1 ||
  stop 5 node_unsupported "$(command -v node) $(node --version 2>/dev/null) cannot run the review checks; put Node.js 22 first on PATH"
jhw_pr_app_review_authorization_from_args ${authorization[@]+"${authorization[@]}"} || stop 2 usage "invalid App review approval"

read_scope() {
  local raw extra
  raw="$(gh pr view "$PR" --repo "$REPO_NWO" --json state,headRefOid,baseRefOid \
    --jq '[.state, .headRefOid, .baseRefOid] | @tsv' 2>/dev/null)" || return 1
  IFS=$'\t' read -r scope_state scope_head scope_base extra <<<"$raw"
  [[ "$scope_state" =~ ^[A-Z]+$ && "$scope_head" =~ ^[0-9a-f]{40}$ && "$scope_base" =~ ^[0-9a-f]{40}$ && -z "$extra" ]]
}

stop_if_moved() {
  [[ "$scope_head" == "$ROUND_HEAD" && "$scope_base" == "$ROUND_BASE_OID" ]] ||
    stop 3 scope_changed "head $ROUND_HEAD -> $scope_head, base $ROUND_BASE_OID -> $scope_base; answers for the old state are not reported, run this again"
}

stop_if_not_open() {
  [[ "$scope_state" == OPEN ]] || stop 2 pr_not_open "PR #$PR is $scope_state"
}

read_scope || stop 5 pr_lookup_failed "PR #$PR of $REPO_NWO could not be read"
stop_if_not_open
ROUND=1 ROUND_HEAD="$scope_head" ROUND_BASE_OID="$scope_base"
jhw_pr_mark_round_started && jhw_pr_mark_round_pushed || stop 5 clock_unavailable "the clock could not be read"
export ROUND ROUND_HEAD ROUND_BASE_OID

private="$(mktemp -d "${TMPDIR:-/tmp}/jhw-pr-request.XXXXXXXX")" || stop 5 state_unavailable "no private directory"
trap 'rm -rf -- "$private"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
export SHIP_ROUND_STATE_FILE="$private/round.state"
# shellcheck source=/dev/null
source "$scripts/pr-round-contract.sh" || stop 5 contract_unavailable "pr-round-contract.sh is not installed next to this file"

have_commits() {
  git cat-file -e "$ROUND_HEAD^{commit}" 2>/dev/null && git cat-file -e "$ROUND_BASE_OID^{commit}" 2>/dev/null
}

# 0 usable, 3 not usable (claude_reason says why), anything else: the lookup failed.
claude_available() {
  local raw text
  if ! raw="$(gh api "repos/$REPO_NWO/actions/workflows/claude.yml" --jq '[.state, .path] | @tsv' 2>"$private/error")"; then
    claude_reason=workflow_unavailable
    grep -Fq 'HTTP 404' "$private/error" && return 3
    return 1
  fi
  claude_reason=workflow_disabled
  [[ "$raw" == active$'\t'.github/workflows/claude.yml ]] || return 3
  text="$(gh api -H 'Accept: application/vnd.github.raw+json' "repos/$REPO_NWO/contents/.github/workflows/claude.yml" 2>/dev/null)" || return 1
  # The wait below finds the run by this title, so a workflow without it cannot be told apart from another request's run.
  claude_reason=workflow_event_contract_unsupported
  # shellcheck disable=SC2016
  grep -Eq '^  issue_comment:' <<<"$text" &&
    grep -Fxq 'run-name: jhw-review-comment-${{ github.event.comment.id || github.run_id }}' <<<"$text" || return 3
}

# Check every reviewer before asking any of them.
codex_reason='' claude_reason=''
if [[ -n "$want_codex" ]]; then
  jhw_pr_origin_matches_repo || stop 2 wrong_checkout "run this inside a checkout whose origin is $REPO_NWO"
  have_commits || git fetch --no-tags --quiet origin "refs/pull/$PR/head" "$ROUND_BASE_OID" || true
  have_commits || stop 5 commits_unavailable "the PR head or base commit could not be fetched from origin"
  JHW_PR_CODEX_APP_ACTOR="$(jhw_pr_repo_has_app_canary codex)" && rc=0 || rc=$?
  case "$rc" in
    0) export JHW_PR_CODEX_APP_ACTOR ;;
    3) want_codex=UNAVAILABLE codex_reason=canary_unavailable ;;
    *) stop 5 canary_check_failed "whether Codex is installed could not be checked; this does not mean that it is missing" ;;
  esac
fi
if [[ -n "$want_claude" ]]; then
  claude_available && rc=0 || rc=$?
  case "$rc" in
    0) claude_reason='' ;;
    3) want_claude=UNAVAILABLE ;;
    *) stop 5 workflow_check_failed "whether the Claude workflow is usable could not be checked; this does not mean that it is missing" ;;
  esac
fi

comment_url() {
  printf 'https://github.com/%s/pull/%s#issuecomment-%s' "$REPO_NWO" "$PR" "${1}"
}

request_claude() {
  local actor marker endpoint raw extra
  actor="$(gh api user --jq .login 2>/dev/null)" || return 1
  [[ "$actor" =~ ^[A-Za-z0-9-]+$ ]] || return 1
  marker="<!-- jhw-pr:mention-request reviewer=claude head=$ROUND_HEAD base=$ROUND_BASE_OID -->"
  endpoint="repos/$REPO_NWO/issues/$PR/comments?per_page=100"
  raw="$(gh api "$endpoint" --paginate \
    --jq ".[] | select(.user.login == \"$actor\" and ((.body // \"\") | contains(\"$marker\"))) | [.id, .created_at] | @tsv" 2>/dev/null)" || return 1
  if [[ -z "$raw" ]]; then
    raw="$(gh api "$endpoint" -X POST -f "body=@claude review

$marker" --jq '[.id, .created_at] | @tsv' 2>/dev/null)" || return 1
  fi
  IFS=$'\t' read -r claude_id claude_at extra <<<"$(tail -n 1 <<<"$raw")"
  [[ "$claude_id" =~ ^[1-9][0-9]*$ && -z "$extra" ]] && ship_timestamp_epoch "$claude_at" >/dev/null
}

# The checks above can take a while on a busy repository; do not ask for a review of a commit that is already old.
read_scope || stop 5 pr_lookup_failed "PR #$PR of $REPO_NWO could not be read"
stop_if_moved
stop_if_not_open
codex_id='' claude_id='' claude_at=''
if [[ "$want_codex" == pending ]]; then
  jhw_pr_request_eligible_apps "$ROUND_HEAD" codex && rc=0 || rc=$?
  if (( rc == 4 )); then
    case "$JHW_PR_APP_REQUEST_STATUS" in
      APPROVAL_REQUIRED|STOP_RECOMMENDED) printf 'to ask once more: --approve-app-review codex:%s\n' "$JHW_PR_APP_APPROVAL_TOKEN" >&2 ;;
      OVERRIDE_REQUIRED) printf 'to ask once more: --override-app-review codex:%s --override-reason <reason>\n' "$JHW_PR_APP_OVERRIDE_TOKEN" >&2 ;;
      PENDING) printf 'an earlier Codex request for another head or base has no answer yet; run this again when Codex has answered it or when it is older than %s minutes (--timeout), or ask only --reviewers claude now\n' "$timeout" >&2 ;;
    esac
    stop 4 "$JHW_PR_APP_REQUEST_REASON" "Codex was not asked and no other reviewer was asked"
  fi
  [[ "$rc" == 0 && "$SHIP_CODEX_REQUEST_COMMENT_ID" =~ ^[1-9][0-9]*$ ]] ||
    stop 5 "${JHW_PR_APP_REQUEST_REASON:-request_failed}" "Codex could not be asked"
  codex_id="$SHIP_CODEX_REQUEST_COMMENT_ID"
  printf 'codex: waiting on %s\n' "$(comment_url "$codex_id")" >&2
fi
if [[ "$want_claude" == pending ]]; then
  request_claude || stop 5 request_failed "Claude could not be asked"
  printf 'claude: waiting on %s\n' "$(comment_url "$claude_id")" >&2
fi

now() { date +%s; }
wait_started="$(now)"
deadline=$(( wait_started + timeout * 60 ))

# What the last looks found, so that the end of the wait is not reported as silence: *_unread is 1 when GitHub could
# not be read, codex_unsaved is the reason to report for a Codex result that is not recorded yet, and claude_silent
# counts the looks at a finished run without an answer.
look_at_codex() {
  _ship_codex_signal_status
  codex_unread=0
  case "$SHIP_CODEX_REVIEW_STATUS:${SHIP_CODEX_REVIEW_REASON:-}" in
    PENDING:*|FAILED:review_scope_changed) codex_unsaved='' codex_unrecorded=0; return ;;
    # A failed lookup says nothing about the reviewer, so it is never recorded on the PR.
    FAILED:signal_lookup_failed) codex_unread=1; return ;;
    # A request that is being reused can be older than the timeout; this run still waits its own full time.
    TIMEOUT:*) codex_unsaved='' codex_unrecorded=0; (( $(now) >= deadline )) || return ;;
    CLEAN:*|FEEDBACK:*) codex_unsaved=result_record_failed ;;
    # A refusal is not an answer, so it keeps its own reason whether it can be recorded or not.
    *) codex_unsaved="$SHIP_CODEX_REVIEW_REASON" ;;
  esac
  if _ship_codex_record_signal; then
    want_codex="$SHIP_CODEX_REVIEW_STATUS"
    codex_reason="${SHIP_CODEX_REVIEW_REASON:-}"
  elif (( ++codex_unrecorded >= 3 )); then
    want_codex=FAILED codex_reason="$codex_unsaved"
  fi
}

look_at_claude() {
  # One comment starts several workflows with the same title, so only runs of claude.yml are listed.
  local raw id status conclusion url extra answer kind
  claude_unread=1
  raw="$(gh api "repos/$REPO_NWO/actions/workflows/claude.yml/runs?event=issue_comment&created=%3E%3D$claude_at&per_page=100" --paginate \
    --jq ".workflow_runs[] | select(.display_title == \"jhw-review-comment-$claude_id\") | [.id, .status, (.conclusion // \"-\"), .html_url] | @tsv" 2>/dev/null)" || return
  if [[ -z "$raw" ]]; then
    claude_unread=0
    (( $(now) < wait_started + SHIP_TRIGGER_GRACE_SECONDS )) || { want_claude=FAILED; claude_reason=run_not_started; }
    return
  fi
  IFS=$'\t' read -r id status conclusion url extra <<<"$(LC_ALL=C sort -n <<<"$raw" | tail -n 1)"
  [[ "$id" =~ ^[1-9][0-9]*$ && -n "$url" && -z "$extra" ]] || return
  claude_link="run=$url"
  [[ "$status" == completed ]] || { claude_unread=0 claude_silent=0; return; }
  [[ "$conclusion" == success ]] || { want_claude=FAILED; claude_reason="workflow_$conclusion"; return; }
  answer="$(gh api "repos/$REPO_NWO/issues/$PR/comments?per_page=100" --paginate \
    --jq ".[] | select(.user.type == \"Bot\" and .id > $claude_id and ((.body // \"\") | contains(\"($url)\"))) | [(if (.body | startswith(\"**Claude encountered an error\")) then \"error\" else \"answer\" end), .html_url] | @tsv" 2>/dev/null)" || return
  claude_unread=0
  if [[ -z "$answer" ]]; then
    (( ++claude_silent < 3 )) || { want_claude=FAILED; claude_reason=answer_missing; }
    return
  fi
  IFS=$'\t' read -r kind url extra <<<"$(tail -n 1 <<<"$answer")"
  claude_link="answer=$url"
  if [[ "$kind" == error ]]; then
    want_claude=FAILED claude_reason=reviewer_response_failed
  else
    want_claude=ANSWERED
  fi
}

# Give every reviewer that is still pending what the last looks found, or the status ${1} when they found nothing.
end_wait() {
  if [[ "$want_codex" == pending ]]; then
    want_codex="${1}"
    (( codex_unread == 0 )) || { want_codex=FAILED; codex_reason=signal_lookup_failed; }
    [[ -z "$codex_unsaved" ]] || { want_codex=FAILED; codex_reason="$codex_unsaved"; }
  fi
  if [[ "$want_claude" == pending ]]; then
    want_claude="${1}"
    (( claude_silent == 0 )) || { want_claude=FAILED; claude_reason=answer_missing; }
    (( claude_unread == 0 )) || { want_claude=FAILED; claude_reason=lookup_failed; }
  fi
}

claude_link='' claude_silent=0 claude_unread=0 codex_unread=0 codex_unsaved='' codex_unrecorded=0 unreadable=0 closed=0
while :; do
  # The loop ends only on a look at the PR that came after the last answer was read.
  if read_scope; then
    unreadable=0
    stop_if_moved
    [[ "$want_codex" == pending || "$want_claude" == pending ]] || break
    [[ "$scope_state" == OPEN ]] || { closed=1; end_wait pending; break; }
    [[ "$want_codex" != pending ]] || look_at_codex
    [[ "$want_claude" != pending ]] || look_at_claude
    (( $(now) < deadline )) || end_wait TIMEOUT
    [[ "$want_codex" == pending || "$want_claude" == pending ]] || continue
  else
    (( ++unreadable < 10 )) || stop 5 pr_lookup_failed "PR #$PR could not be read ten times in a row; run this again to go on waiting"
  fi
  sleep 20
done

result=0
report() {
  local line="${1} ${2}"
  [[ -z "${3}" || "${3}" == none ]] || line+=" reason=${3}"
  [[ -z "${4}" ]] || line+=" ${4}"
  [[ -z "${5}" ]] || line+=" request=$(comment_url "${5}")"
  printf '%s\n' "$line"
  case "${2}:${3}" in
    CLEAN:*|FEEDBACK:*|ANSWERED:*) ;;
    *lookup_failed|*:result_record_failed) result=5 ;;
    *) (( result == 5 )) || result=1 ;;
  esac
}
if [[ -n "$want_codex" && "$want_codex" != pending ]]; then
  detail=''
  [[ "$want_codex" != CLEAN && "$want_codex" != FEEDBACK ]] || detail="blocking=${SHIP_CODEX_BLOCKING_COUNT:-0}"
  report codex "$want_codex" "$codex_reason" "$detail" "$codex_id"
fi
if [[ -n "$want_claude" && "$want_claude" != pending ]]; then
  report claude "$want_claude" "$claude_reason" "$claude_link" "$claude_id"
fi
(( closed == 0 )) || stop_if_not_open
exit "$result"
