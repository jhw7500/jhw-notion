---
description: "/jhw:pr 안내 — 머지 helper가 다시 확인하는 것"
user-invocable: false
disable-model-invocation: true
---

# /jhw:pr 안내 — 머지 helper가 다시 확인하는 것

동작 순서 7의 `jhw_pr_merge_reviewed_head`가 하는 검사다. 거부하면 이유를 보고하고 멈춘다. `Codex is not CLEAN at merge time`으로 거부했으면 다시 실행할지, 고쳐서 새로 리뷰받을지를 `pr-rounds.md`에서 확인한다.

이 helper는 review-on policy에서 상태가 0개인 vacuous CLEAN을 거부하고 모든 상태가 `CLEAN`인지 확인한 뒤, `jhw_pr_validate_round_exclusions`로 #200 제외를 다시 검사한다: 라운드 계획 때 잡은 `ROUND_PLANNED_REVIEWERS`가 없으면 거부하고, 그것이 남은 `ROUND_EXPECTED_REVIEWERS`와 `ROUND_UNAVAILABLE_REVIEWERS` 제외 리뷰어의 합과 정확히 같고 둘이 겹치지 않으며, 모든 제외 사유가 허용 목록에 있고, 제외된 run이 reviewed head에서 그 workflow의 가장 새로운 완료 run/attempt(더 새롭거나 진행 중인 run 없음 — `review:request`가 아닌 라벨 이벤트로 job이 건너뛰어진 `skipped` run만 무시)여야 한다. force-review `workflow_dispatch` run은 같은 PR head를 리뷰해도 dispatch한 ref의 SHA를 달아 head 목록에 나오지 않고 대상 PR도 드러내지 않으므로, 그 workflow의 dispatch run이 제외된 run보다 새롭거나 끝나지 않았으면 다른 PR 것이라도 거부한다(`skipped` dispatch만 무시). 두 run 목록은 빈 필드가 열을 밀지 않도록 단위 구분자로 읽고, 제외된 reviewer의 workflow 행만 판정한다. 그 행의 id·attempt가 양의 정수가 아니거나, `status`가 GitHub run 상태(`completed`·`in_progress`·`queued`·`waiting`·`requested`·`pending`)가 아니거나(빈 값·null 포함), `event`가 비었거나, 필드가 남으면 목록 조회 실패와 마찬가지로 사유를 출력하고 거부한다. 그다음 base OID를 즉시 재검증한다. 제외가 있으면 push 직전에 `jhw_pr_post_exclusion_comment`가 head별 제외 코멘트를 남기며, 게시(또는 중복 확인)에 실패하면 머지하지 않는다. native GitHub 정책을 우회하지 않도록 classic protection이 꺼져 있고 적용 active rule이 0개이며 repository가 merge commit을 허용한다는 세 조건을 권위 있게 확인하지 못하면 중단한다. 무료 요금제의 비공개 저장소에서는 GitHub가 rule 조회를 정해진 403 문구로 거절한다. 그런 저장소에는 rule을 걸 수 없으므로 이 응답만 rule 0개로 읽고 `rulesets: not available`을 출력한다(#436). 다른 실패 응답은 확인하지 못한 것으로 본다. 허용된 direct merge는 GitHub의 `refs/pull/<PR>/merge`가 정확한 reviewed base/head 두 부모를 갖는지 확인한 뒤, base와 동일 저장소 head를 그 merge commit으로 전진시키는 단일 `git push --atomic`에 명시적 두 ref lease를 건다. base 또는 head가 그 사이 바뀌면 어느 ref도 갱신하지 않는다.
