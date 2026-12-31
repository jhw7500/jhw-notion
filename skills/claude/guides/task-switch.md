---
description: "/jhw:task 안내 — 전환(switch)"
user-invocable: false
disable-model-invocation: true
---

# /jhw:task 안내 — 전환(switch)

## 전환 (switch)

사용자가 "현재 Task를 마무리하고 다른 작업으로 넘어간다"를 명시적으로 요청한 경우에만 사용한다. 전환은 새 커맨드가 아니라 `task.md`의 **종료(finish)와 새 Task 시작/재개(start)의 연속 실행**이다. 서버에 switch 커맨드는 없으며 두 명령의 규격·정지 조건을 그대로 따른다.

1. **입력을 한 번에 수집한다.** 현재 Task의 `<current-tsk-id>`·Claim·종료 status(completed면 `--outcome` 포함)와 validation 1개 이상, 그리고 대상 좌표 — 기존 Task 재개면 별개의 `<target-tsk-id>`, 신규면 대상 checkout root와 Issue URL 또는 temporary 등록 필드. validation은 세션에서 실제 수행된 검증 근거만 사용하고 자동 생성하지 않는다. 현재 Task ID와 resume target Task ID를 같은 placeholder나 변수로 재사용하지 않는다.
2. **대상 좌표를 추측하지 않는다.** `--repo-path`는 대상 checkout의 절대 Git root를 확인해 사용하고, 신규 start의 Project/Repository association은 launcher resolver가 확정한다.
3. **(필요 시) Issue를 먼저 만든다.** 대상 Issue가 아직 없으면 사용자 제공 제목·본문으로 `gh issue create --repo <owner>/<repo>`를 실행하고, 반환된 URL만 authority coordinate로 사용한다. Issue 생성이 실패하면 finish 전이므로 아무것도 변하지 않은 상태다 — 멈추고 보고한다.
4. **대상의 absolute exact Git root를 finish 전에 검증하고 보존한다.** path가 absolute가 아니거나 `git -C ... rev-parse --show-toplevel` 결과와 exact match하지 않으면 lifecycle call 없이 멈춘다. `--status handoff`이면 `--next-step`에 대상 Issue URL 또는 Task 좌표를 남긴다. 별도 preflight·portfolio lookup은 실행하지 않는다. launcher가 finish/start 각각에서 hidden preflight를 수행한다. finish가 nonzero이면 **start를 실행하지 않고** 멈추며, finish 뒤에 target gate를 다시 실행하지 않는다.

target checkout도 shell source에 치환하지 않고 process environment의 `JHW_TARGET_CHECKOUT` 한 argv value로 전달한다. 다음 shared block을 finish 전에 한 번 실행하고, 이어서 `task.md` 「종료」의 adapter 선택·설치 파일 실행 block과 선택한 start tail 하나를 같은 shell에서 순서대로 compose한다. finish 실행 파일이 없거나 nonzero이면 start하지 않으며, 문서 본문이나 raw control 호출로 fallback하지 않는다.

<!-- task-lifecycle-contract: switch-target-root:begin -->
```bash
test -n "${JHW_TARGET_CHECKOUT-}" || exit 1
test "${JHW_TARGET_CHECKOUT#/}" != "$JHW_TARGET_CHECKOUT" || exit 1
target_root="$(git -C "$JHW_TARGET_CHECKOUT" rev-parse --show-toplevel)" || exit $?
test "$target_root" = "$JHW_TARGET_CHECKOUT" || exit 1
```
<!-- task-lifecycle-contract: switch-target-root:end -->

Formal target start tail:

<!-- task-lifecycle-contract: switch-formal-start:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task start \
  --resolve-from-checkout true --repo-path "$target_root" \
  --issue-url "$JHW_TARGET_ISSUE_URL" \
  --origin-adapter "$JHW_ORIGIN_ADAPTER" --session "$JHW_SESSION_VALUE"
```
<!-- task-lifecycle-contract: switch-formal-start:end -->

Temporary target start tail은 `task-create.md`의 Temporary Task와 같은 numbered process-environment 계약을 사용하며 모든
`done`·`scope`를 finish 입력과 섞지 않고 별도 argv pair로 만든다. 아래 block은 각각 1개인
canonical 형식이다. 여러 값은 direct Temporary start와 같은 방식으로 count 검사, numbered
variable 검사, 정규 호출의 argv pair를 같은 개수로 직접 늘린다.

<!-- task-lifecycle-contract: switch-temporary-start:begin -->
```bash
test "${JHW_DONE_COUNT-}" = 1 || exit 1
test "${JHW_SCOPE_COUNT-}" = 1 || exit 1
test -n "${JHW_TEMP_ALIAS-}" || exit 1
test -n "${JHW_TEMP_GOAL-}" || exit 1
test -n "${JHW_ORIGIN_ADAPTER-}" || exit 1
test -n "${JHW_SESSION_VALUE-}" || exit 1
test -n "${JHW_DONE_1-}" || exit 1
test -n "${JHW_SCOPE_1-}" || exit 1
"$HOME/.local/bin/jhw-control-host" task start \
  --resolve-from-checkout true --repo-path "$target_root" \
  --temp-alias "$JHW_TEMP_ALIAS" --goal "$JHW_TEMP_GOAL" \
  --done "$JHW_DONE_1" --scope "$JHW_SCOPE_1" \
  --origin-adapter "$JHW_ORIGIN_ADAPTER" --session "$JHW_SESSION_VALUE"
```
<!-- task-lifecycle-contract: switch-temporary-start:end -->

Existing Task target start tail은 registration/resolver field 없이 retained root와 별개의 target Task ID를 사용한다.

<!-- task-lifecycle-contract: switch-resume-start:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task start \
  --task "$JHW_TARGET_TASK_ID" --repo-path "$target_root" \
  --origin-adapter "$JHW_ORIGIN_ADAPTER" --session "$JHW_SESSION_VALUE"
```
<!-- task-lifecycle-contract: switch-resume-start:end -->

5. **start를 한 번 실행한다.** Formal/Temporary는 resolver start, Existing Task는 `--task` resume만 사용한다. `--session`은 같은 switch 요청의 session-id를 승계하고 현재 TUI의 exact `--origin-adapter`를 함께 전달한다. external gate rerun, raw control, rollback, automatic refinish는 없다.
6. **finish 성공 후 start 실패는 정상적인 부분 완료 상태다.** 이전 Claim은 이미 release되었으며 rollback하거나 release를 되돌리지 않는다. start 오류만 `task-results.md`의 결과 해석 절차대로 보고하며, `TASK_ALREADY_CLAIMED` 또는 `TASK_SESSION_BUSY`이면 기존 규칙대로 bounded 좌표만 보여주고 멈춘다. finish는 절대 반복하지 않는다. 이후 start는 별도 사용자 승인을 받고 해당 error의 결과 해석 규칙이 허용할 때만 새로 실행하며, `REGISTRY_MOVED_DURING_READ`는 자동 retry나 explicit-mode fallback을 허용하지 않는다. target Repository가 미등록되어 `PROJECT_REPOSITORY_NOT_FOUND`이거나 association이 ambiguous이면 이전 Claim release 뒤 start가 실패할 수 있다. 자동 rollback이나 성공 약속을 하지 않는다.
7. **결과를 함께 보고한다.** 종료한 Task(current-tsk-id, status, released claim)와 시작한 Task(target-tsk-id, 새 claim_id, branch, worktree_ref)를 서로 구분해 한 번에 보여준다.

completed 전환이어도 이전 worktree는 병합 여부 판정에 따라 남을 수 있다. 전환이 cleanup을 대신하지 않으며, 정리는 `task-recovery.md`의 released-generation cleanup 절차를 따른다.
