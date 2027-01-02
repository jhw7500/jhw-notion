---
description: "/jhw:pr 안내 — 라운드 값, App 요청 기록과 예산"
user-invocable: false
disable-model-invocation: true
---

# /jhw:pr 안내 — 라운드 값, App 요청 기록과 예산

## auto-fix 라운드 트리거 계약

이 계약은 **재푸시 라운드(2+)에서만** 실행한다. `ROUND_STARTED_AT`은 push 직전 필터 경계, `ROUND_PUSHED_AT`은 성공한 push 직후 생성 유예 경계이고, `ROUND_HEAD`와 `ROUND_BASE_OID`는 push/base reconcile 후의 정확한 40자리 SHA다. App 요청 상태 파일은 요청 코멘트 ID·GitHub가 반환한 생성 시각·대상 HEAD·base OID를 보존하며, 같은 HEAD/base OID를 재시도할 때만 숨은 마커로 기존 요청을 재사용한다. 상태 갱신은 검증된 부모 디렉터리에서 `mktemp`로 배타 생성한 0600 regular file을 쓴 뒤 원자적으로 교체하며, 심링크·비정규 target은 거부한다. Claude/Gemini workflow는 push 완료 후 3회 폴링에 해당하는 180초 동안 현재 HEAD의 새 run 생성을 확인하고, 그 뒤에도 없으면 `TRIGGER_FAILED`다. 20분 `SHIP_TIMEOUT_MIN`은 **시작된 리뷰의 응답 대기**에만 적용한다. App 리뷰의 제한 시각은 요청 시각에, 워크플로우 리뷰의 제한 시각은 `ROUND_PUSHED_AT`에 이 시간을 더한 값이다. 새 셸에는 이 라운드에서 처음 정한 `ROUND_PUSHED_AT`을 그대로 넘긴다.

라운드 계약은 `pr-round-contract.sh`와 `pr-round-execute.sh`에 있다. 이 둘만 떼어 실행하지 않는다. 같은 셸에서 `pr-review-mode.sh`를 먼저 불러오며, 복제한 접착 스크립트를 쓰는 경우 실행 전에 옛 repository·PR·head·base 좌표와 라운드 번호, 라운드 상태 파일 이름이 남았는지 고정 문자열로 검색한다.

실행 시 `ROUND`, `ROUND_STARTED_AT`, `ROUND_PUSHED_AT`, `ROUND_HEAD`, `ROUND_BASE_OID`, `SHIP_ROUND_STATE_FILE`을 라운드별로 새로 잡고, `--block-on` 값을 `SHIP_BLOCK_ON`에 전달한다. 최초 라운드는 `jhw_pr_apply_new_pr_policy` 또는 `jhw_pr_apply_existing_pr_policy`가 review-triggering mutation 전에 floor·예상 event·`ROUND_STARTED_AT`을 캡처하고 마지막 trigger mutation 뒤에 `ROUND_PUSHED_AT`을 export하므로, 호출자는 최초 라운드의 두 시각을 다시 잡지 않는다. auto-fix 라운드는 push 전에 `jhw_pr_capture_workflow_run_floors "$ROUND_HEAD" "${JHW_PR_AVAILABLE_WORKFLOWS:-}"`를 실행하고 `JHW_PR_WORKFLOW_TRIGGER_EVENT=pull_request`로 설정한다. `pr-round-execute.sh`의 호출은 문자열 입력을 명령으로 바꾸지 않는 닫힌 reviewer/workflow 집합이다. 라운드 event는 `pull_request`뿐이며 그 외 값은 거부한다. 변경 없는 ready `request`는 labeled run, 새 PR·기존 draft ready 또는 새 head push를 발생시킨 `request|auto=true`는 ready/synchronize run으로 모두 floor 이후 `pull_request` run만 기다리되 App은 현재 head/base OID에 명시적으로 요청한다. 이전 round의 같은-head run은 timestamp가 같아도 floor가 제외한다. `skip`과 `auto=false`는 AI 요청·대기를 하지 않는다.

`jhw_pr_request_eligible_apps`는 각 요청을 `reviewer/status/reason/comment_id/requested_at/created/head/base_oid` 행으로 보존한다. 새 Codex/Gemini Code Assist 요청 코멘트에는 `app-review-attempt:v1` 영수증을 함께 넣고, terminal 판정 직후 `jhw_pr_record_app_review_result <reviewer> <request_comment_id> <status> <reason> <blocking_count> <finding_digest>`로 `app-review-result:v1`을 기록한다. 다른 HEAD나 base로 보낸 앞 Codex 요청에 결과가 없으면, 새 요청을 보내기 전에 그 요청의 HEAD와 base로 답을 한 번 읽는다. 답이 있으면 기록하고 새로 요청한다. 답이 없으면 `PENDING/app_review_pending`으로 멈추고, 그 요청이 `SHIP_TIMEOUT_MIN`을 넘겼으면 `TIMEOUT`을 기록한 뒤 새로 요청한다. 다음은 그 요청의 답인지 확인할 수 없어 답이 없는 것으로 친다: Codex가 그 HEAD를 검토했다고 밝히지 않은 `+1`, 그 요청 뒤에 누구든 다른 base로 요청한 `+1`, 같은 HEAD와 base를 적은 요청 댓글이 둘 이상일 때의 지적과 `+1`, 서로 다른 답이 같은 초에 온 경우. 답을 읽지 못하면 `earlier_answer_unread`, 결과를 기록하지 못하면 `earlier_answer_unrecorded`로 끝나며 새로 요청하지 않는다. 같은 명령을 다시 실행한다. Codex의 최초 `FAILED/signal_lookup_failed`(blocker 0)나 `TIMEOUT` 뒤에는 새로 요청하지 않고 같은 요청을 `ship_codex_signal_status`로 다시 조회한다. 새 셸이면 `ship_codex_trigger`를 먼저 불러 그 요청의 좌표를 되찾는다. 아직 답이 없으면 `TIMEOUT`이 그대로 남는다. PR 본문의 `+1`에는 검토한 커밋이 없으므로, 다시 조회한 `CLEAN`은 그 요청 뒤에 Codex가 이 HEAD를 검토했다고 밝혔을 때만 기록한다. 이 HEAD에 남긴 review나 inline comment, 요청 댓글에 직접 단 `+1`, 답 댓글에 적은 `Reviewed commit`이 그 증거다. 그 요청 뒤에 누구든 다른 base로 요청했으면 증거가 있어도 기록하지 않는다. 기록하지 않으면 조회 결과는 `FAILED/result_record_failed`이고, 새 커밋을 push해 다시 요청하거나 사용자가 직접 판단한다. 수집기가 같은 요청·HEAD·base에서 CLEAN 또는 FEEDBACK을 확인하면 최초 결과 댓글 ID를 `supersedes_comment_id`로 참조하는 결과를 한 번 덧붙인다. 기록기와 예산 판독기는 각 후속 영수증의 원본·요청·리뷰어·snapshot을 검증한다. 동시에 기록한 동일 판정은 가장 이른 댓글 ID의 영수증으로 한 번 집계하고 재조회 때 재사용한다. 최초 결과는 이렇게 합치지 않는다. 두 세션이 같은 요청의 최초 결과를 동시에 기록하면 `duplicate result state` 오류와 함께 `budget_ledger_invalid`로 멈추고 머지도 거부한다. 두 결과 댓글의 숨은 `app-review-result-state`를 base64로 풀어 요청·범위·판정이 모두 같으면 사용자의 승인을 받아 나중 댓글을 지우고 다시 실행한다. 다르면 지우지 않고 보고한다. 재조회 결과는 리뷰·예산에 남긴다. 복구 CLEAN도 완료 1회이며 3·4회 경계에서는 다음 리뷰에 표준 승인이 필요하다. 정식 머지 helper는 Codex CLEAN 행에 대해 현재 actor의 댓글 원장과 실제 diff·snapshot을 다시 읽고, 같은 요청의 최종 판정이 최초 v1 CLEAN이나 재조회로 복구한 CLEAN(차단 0, digest none)일 때만 그 요청의 좌표로 Codex 신호를 한 번 더 조회한다. 이 조회도 CLEAN이어야 머지하며, 결과는 원장에 기록하지 않는다. 기록 뒤에 차단 지적·부정 반응·실패 응답이 왔거나 CLEAN 신호가 사라졌거나 조회에 실패하면 `Codex is not CLEAN at merge time`으로 머지를 거부한다. 조회 실패는 같은 머지 명령을 다시 실행하면 풀리고, 새 지적은 고쳐서 새 HEAD로 다시 리뷰받는다. 늦게 온 지적은 원장에 남지 않는다. 그래서 같은 요청을 다시 수집하면 `FAILED/result_record_failed`가 나와 `--auto-fix` push가 막히고, 예산은 그 요청을 blocker 0인 정상 완료로 계속 집계한다. 이때 예산이 `STOP_RECOMMENDED`를 내더라도 PR을 진행하지 말고, 지적을 직접 고쳐 push한 뒤 새 HEAD의 리뷰를 요청한다. 정상 완료가 3회 이상이면 이 요청에도 아래 승인 token이 필요하다. 최초 결과가 없는 구형 요청, 범위 불일치와 충돌은 자동 머지를 차단한다. 마지막 조회와 Git ref 갱신을 하나로 묶을 수단이 없어 그 사이에 도착한 지적은 막지 못한다. 이 원장은 세션과 HEAD 변경을 넘어 `(repo, PR, reviewer)`별 정상 완료·provider 실패·timeout·잔여 blocker·novelty·변경량·소요 시간을 분리 집계한다. 정상 완료 3회 뒤에는 현재 reviewer/PR/head/base OID/diff hash에 결합된 `--approve-app-review` token, 5회부터는 `--override-app-review` token과 `--override-reason`이 필요하다. 승인 token은 요청 코멘트 자체에 소비 영수증으로 원자 기록되며 다른 snapshot이나 다음 요청에 재사용할 수 없다. 정상 완료가 3·4회이고 승인 token이 없을 때, 최신 정상 판정이 재조회 없이 기록한 최초 CLEAN이고 blocker가 0이면 `STOP_RECOMMENDED`로 PR 진행을 권고한다. 최신 FEEDBACK은 blocker가 0이어도 추가 리뷰에 승인이 필요하다.

Codex 행은 다음 App을 요청하기 전에 request comment ID·요청 시각·head·base OID를 Codex 폴링 및 라운드 상태에 즉시 복사하므로 Gemini 결과가 generic 변수를 덮어써도 좌표가 유지된다. 같은 head라도 base OID가 바뀌면 기존 요청과 결과를 재사용하지 않으며 poll과 merge가 모두 scope drift로 실패한다. `eyes`는 요청 시작 확인일 뿐이라 PENDING이며, current-head review/inline comment 또는 요청 이후 `+1`만 terminal 신호다. PR 루트 reaction은 요청 좌표가 없으므로 요청 시각보다 엄격히 나중인 초만 인정하고, 정확한 요청 댓글 endpoint의 reaction은 같은 초도 그 요청에 귀속한다. inline comment는 `commit_id`와 `original_commit_id`가 모두 현재 HEAD여야 하므로 과거 diff에서 재매핑된 코멘트는 무시한다. 중앙 workflow가 `UNAVAILABLE`이면 보고하고 다른 planned reviewer를 계속하되, 유예 안에 run이 없거나 모호한 같은-head run은 `TRIGGER_FAILED`다. 시작된 run이 `SHIP_TIMEOUT_MIN`을 넘기면 `TIMEOUT`이다.

인자 파서는 `--reviewers`의 쉼표 목록을 `JHW_PR_REVIEWERS_FILTER`에 그대로 한 번만 저장하며,
옵션이 없으면 그 변수 자체를 unset 상태로 둔다. `jhw_pr_prepare_review_plan`은 `--app-reviewers` 범위 안의 App만 자격 검사하고
그중 eligible App을 `JHW_PR_ELIGIBLE_APPS`에 넣는다. `jhw_pr_select_expected_reviewers`가
`JHW_PR_ELIGIBLE_APPS`와 preflight된 workflow 목록만으로 현재 라운드의 canonical expected reviewer 집합을 만든다.
정책상 비활성인 `gemini-code-assist[bot]` 신호는 수집 결과에 보이더라도 unsolicited 정보로만 보고
terminal/merge status에 넣지 않는다. managed `gemini`와 `gemini-code-assist`는 서로 다른 행이며,
어느 한쪽의 CLEAN·FEEDBACK·FAILED도 다른 쪽을 대체하지 않는다.

`--reviewers`가 있으면 먼저 `gemini-assist`를 `gemini-code-assist`로 정규화한 뒤
`(preflight된 workflow ∪ JHW_PR_ELIGIBLE_APPS) ∩ 요청한 reviewer`만 `ROUND_EXPECTED_REVIEWERS`로 만든다.
`JHW_PR_UNAVAILABLE_WORKFLOWS`와 `JHW_PR_UNAVAILABLE_APPS`, 라운드마다 비우는 `ROUND_UNAVAILABLE_REVIEWERS`의 행은 보고 전용이며
`ROUND_REVIEW_STATUSES`에 복사하지 않는다. `ROUND_UNAVAILABLE_REVIEWERS`는 `pr-review-failures.md`의 '실행 실패 제외 공통 경로 (#200)'만 채우며, 제외마다 `<reviewer>\t<reason>\t<run_id>\t<run_attempt>` 행을 덮어쓰지 않고 덧붙인다. `pr-round-execute.sh`가 선택 직후 `ROUND_PLANNED_REVIEWERS`에 그 라운드 계획을 복사해 두고, 제외 경로는 이 사본을 바꾸지 않는다. 따라서 disabled App만 지정하면
`UNAVAILABLE(gemini-code-assist: policy_disabled)`를 보고하고 App 요청·폴링 없이 종료한다.
`gemini` 선택자는 계속 managed `Gemini Auto PR Review` workflow만 뜻한다.
머지와 auto-fix helper는 익명 `CLEAN`을 받지 않고 `<reviewer>=<STATUS>` 행의 이름·중복·누락을
`ROUND_EXPECTED_REVIEWERS`와 대조하므로 App 상태로 managed workflow 상태를 대신할 수 없다.

legacy v2 코멘트를 읽을 때도 `jhw_pr_reviewed_receipt "$ROUND_HEAD"`가 만드는 정확한 `- Reviewed: <40-sha>`와 완전히 같은 행만 현재-head 증거로 인정한다. 축약 SHA, branch 이름, 이전 head는 인정하지 않는다.
