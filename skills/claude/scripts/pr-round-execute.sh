#!/usr/bin/env bash
ROUND_UNAVAILABLE_REVIEWERS=''
export ROUND_UNAVAILABLE_REVIEWERS
case "$EFFECTIVE_REVIEW_POLICY" in
  request|auto=true)
    if [[ "${JHW_PR_REVIEWERS_FILTER+x}" == x ]]; then
      ROUND_EXPECTED_REVIEWERS="$(jhw_pr_select_expected_reviewers "$JHW_PR_REVIEWERS_FILTER")" || return
    else
      ROUND_EXPECTED_REVIEWERS="$(jhw_pr_select_expected_reviewers)" || return
    fi
    export ROUND_EXPECTED_REVIEWERS
    case "$JHW_PR_WORKFLOW_TRIGGER_EVENT" in
      pull_request) ;;
      *) return 2 ;;
    esac
    ;;
  skip|auto=false)
    ROUND_EXPECTED_REVIEWERS=''
    export ROUND_EXPECTED_REVIEWERS
    ;;
  *) echo "invalid effective review policy" >&2; return 2 ;;
esac
# Exclusion edits ROUND_EXPECTED_REVIEWERS only; the merge helper checks it against this copy.
ROUND_PLANNED_REVIEWERS="$ROUND_EXPECTED_REVIEWERS"
export ROUND_PLANNED_REVIEWERS

if [[ "$EFFECTIVE_REVIEW_POLICY" == request || "$EFFECTIVE_REVIEW_POLICY" == auto=true ]]; then
  # 요청 범위와 자격 검사를 통과한 App에 현재 snapshot의 리뷰를 요청한다.
  jhw_pr_request_eligible_apps "$ROUND_HEAD" "${JHW_PR_ELIGIBLE_APPS:-}" || return
fi

# AI mode와 무관한 필수 gate. 3이면 head가 바뀐 것이므로 이번 결과를 폐기하고 policy부터 재시작한다.
jhw_pr_wait_required_checks "$PR" "$ROUND_HEAD" "$ROUND_BASE_OID"
case "$?" in
  0) ;;
  3) echo "PR head changed; restart review policy" >&2; return 3 ;;
  *) echo "required checks failed" >&2; return 1 ;;
esac
