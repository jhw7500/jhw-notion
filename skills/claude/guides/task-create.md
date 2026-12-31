---
description: "/jhw:task 안내 — Temporary·Child Task와 Work Contract"
user-invocable: false
disable-model-invocation: true
---

# /jhw:task 안내 — Temporary·Child Task와 Work Contract

## Temporary Task

`--done`과 `--scope`는 각각 1개 이상이며 반복 가능하다. 모든 flag 값은 `--`로 시작하면 안 된다 — launcher가 option으로 보고 field 이름 없이 `INVALID_CLI_ARGUMENT`로 거부하며 `--done=<값>` 형태도 받지 않는다.

`task.md`의 authorization gate를 통과한 뒤에만 launcher로 다음 temporary registration fields를 사용한다. Project/Repository association을 caller가 고르거나 명시하지 않는다. scalar는 `JHW_TEMP_ALIAS`, `JHW_TEMP_GOAL`, `JHW_ORIGIN_ADAPTER`, `JHW_SESSION_VALUE`로 전달한다. repeatable 값은 leading-zero 없는 양의 10진수 `JHW_DONE_COUNT`·`JHW_SCOPE_COUNT`와 연속된 `JHW_DONE_1..N`·`JHW_SCOPE_1..N` process environment로 전달한다. 각 값은 비어 있지 않은 정확히 한 argv argument여야 하며 누락·gap·잘못된 count에서는 launcher를 호출하지 않는다. 아래 block은 done·scope가 각각 1개인 canonical 형식이다. 값이 여러 개면 count의 exact 값까지 정한 뒤 각 numbered variable의 `test -n`과 정규 호출의 `--done "$JHW_DONE_N"`·`--scope "$JHW_SCOPE_N"` pair를 번호순으로 직접 반복한다. count와 직접 적은 pair의 개수는 반드시 같아야 한다. shell source, eval, delimiter join, bracket notation, argv array를 사용하지 않는다.

<!-- task-start-contract: temporary:begin -->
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
  --resolve-from-checkout true --repo-path "$REPOSITORY_PATH" \
  --temp-alias "$JHW_TEMP_ALIAS" --goal "$JHW_TEMP_GOAL" \
  --done "$JHW_DONE_1" --scope "$JHW_SCOPE_1" \
  --origin-adapter "$JHW_ORIGIN_ADAPTER" --session "$JHW_SESSION_VALUE"
```
<!-- task-start-contract: temporary:end -->

Temporary Task도 `standalone`으로 저장한다. legacy `expected_scope`와 현재 `--scope`는 표시·migration 입력일 뿐 runtime authority가 아니다. 실제 권한은 Work Contract의 exact grant만 결정한다.

## Child Task

같은 repository에서 독립적인 하위 작업을 수행할 때 formal parent를 먼저 `parent` role로 구성하고 child를 등록한 즉시 Claim한다. child마다 별도 session, Claim, branch, worktree가 필요하며 parent grant는 상속되지 않는다.

```bash
"$HOME/.local/bin/jhw-control-host" task child-start \
  --parent <parent-tsk-id> --alias <child-alias> \
  --repo-path <absolute-checkout-root> --goal <goal> \
  --done <condition> [--done <condition> ...] \
  --required-for-parent true \
  --grant repo.modify:repository:<repo-id>:shared \
  [--grant git.commit:repository:<repo-id>:shared ...] \
  [--depends observes:<tsk-id> ...] \
  --origin-adapter <claude|codex|gemini|opencode> --session <child-session-id>
```

`--required-for-parent`를 생략하면 `true`로 정규화하며, 명시할 때는 정확한 `true|false`만 받는다. child는 별도 Issue source index를 만들지 않고 parent의 Project/repository를 이어받되, Work Contract는 전달한 grant만 가진다.

child 등록은 Claim/start보다 먼저 commit된다. 등록 뒤 admission 또는 worktree 생성이 실패하면 원래 stable `error.code`를 유지하면서 `error.retained_task.task_id`를 반환한다. 먼저 session/resource/preflight 등 원래 실패 원인을 해결한 뒤, 삭제나 재등록 없이 다음 exact 명령으로 그 저장된 child를 시작한다.

```bash
"$HOME/.local/bin/jhw-control-host" task start --task <retained_task.task_id> \
  --repo-path <same-path> --origin-adapter <claude|codex|gemini|opencode> \
  --session <free-valid-session>
```

같은 오류에 `error.retained_claim`도 있으면 위 start보다 먼저 해당 exact Claim generation에 `task-recovery.md`의 recovery 절차를 적용한다. active/released 상태와 안전한 cleanup 여부를 확인한 뒤에만 저장된 child를 재개한다. Task/Claim 파일을 Registry에서 직접 삭제하지 않는다.

성공 결과의 immutable `task_id`, 새 `claim_id`, branch, `worktree_ref`만 이후 명령에 사용한다. `TASK_ALREADY_CLAIMED` 또는 `TASK_SESSION_BUSY`이면 검증된 `error.conflicting_claim`에서 `task_id`, `claim_id`, `host`, `branch`, `worktree_ref`, `started_at` 여섯 좌표만 보여주고 멈춘다. session ID, repository path, token, raw message와 그 밖의 필드는 보고하거나 출력하지 않는다. `TASK_SESSION_BUSY`에서 이 좌표는 같은 exact session을 이미 점유한 active Task/Claim이며, `error.retained_task`가 함께 있으면 그것은 등록됐지만 시작되지 못한 새 child이므로 서로 혼동하지 않는다. 자동 status/finish/takeover하지 않으며, 사용자가 명시적으로 Task 전환을 요청한 경우에만 `task-switch.md`의 전환 절차에 conflicting Task/Claim 좌표를 사용한다.

## Work Contract 구성과 migration

legacy contractless Task 또는 inactive Task의 contract를 구성·교체할 때만 실행한다.

```bash
"$HOME/.local/bin/jhw-control-host" task contract --task <tsk-id> --role standalone \
  --grant repo.modify:repository:<repo-id>:shared \
  [--grant test.host:repository:<repo-id>:shared ...] \
  [--depends blocked_by:<tsk-id> ...]

"$HOME/.local/bin/jhw-control-host" task contract --task <formal-tsk-id> --role parent \
  --grant repo.modify:repository:<repo-id>:shared
```

순서는 `finish/handoff → task contract → task start --task ...`다. active Claim의 snapshot은 Task record 수정으로 바뀌지 않으므로 `TASK_CONTRACT_ACTIVE`를 우회하거나 active Claim을 제자리 수정하지 않는다. 변경된 grant를 쓰려면 반드시 새 Claim을 획득한다. command는 새 Task ID를 만들지 않으며 source identity, alias, legacy `expected_scope`를 보존한다.

adapter 필드가 없던 legacy active Claim/history는 lifecycle 조회와 recovery를 위해 계속 파싱되지만 Guard authority로는 사용할 수 없다. 같은 host/session의 legacy active Claim이 있으면 새 adapter tuple을 임의로 추정하거나 겹쳐 Claim하지 않는다. `recover --action status`로 exact generation을 확인하고, 사용자가 별도 승인한 `takeover --origin-adapter ... --session ...`으로 adapter-bound successor를 만들거나 `force-end` 후 필수 adapter를 넣어 `task start --task ...`를 실행한다. Registry record에 `origin_adapter`를 직접 덧붙이지 않는다.

`TASK_CONTRACT_REQUIRED`는 legacy Task가 새 Claim에 필요한 contract가 없다는 뜻이다. `RESOURCE_AUTHORITY_MISMATCH`는 repository/Issue 등 exact resource가 Task authority와 다르고, `RESOURCE_AUTHORITY_UNSUPPORTED`는 등록된 board처럼 검증 가능한 authority가 없거나 독립 remote/firmware/deployment resource가 아직 지원되지 않는 경우다. Board registry/state가 없거나 손상되면 fail-closed하므로 text ID로 우회하지 않는다.

`TASK_CONTRACT_MISMATCH`는 기존 formal source 또는 temporary alias에 명시한 role/grant/coordination/dependency가 저장된 계약과 다르다는 뜻이다. 저장된 계약을 그대로 사용할 의도면 registration flag를 반복하지 말고 `task start --task <tsk-id>`를 사용한다. 계약을 바꿀 의도면 Claim이 inactive인지 확인하고 `task contract`로 role과 전체 contract를 교체한 뒤 `task start --task`로 새 Claim을 획득한다. 일부 grant/dependency만 보내거나 더 넓은 grant를 registration reuse에서 조용히 적용하지 않는다.

`PARENT_ROLE_DEMOTION_BLOCKED`는 formal parent를 참조하는 child가 하나라도 있어 `standalone` 전환을 거부했다는 뜻이다. active/handoff/completed/abandoned 여부와 무관하다. parent role을 유지하거나, child topology를 옮기거나 제거하는 별도 지원 workflow가 완료될 때까지 전환을 멈춘다. 이 오류를 우회하려고 Registry의 child record/source index를 직접 수정·삭제하지 않는다. child가 있는 parent의 contract만 교체할 때는 role을 `parent`로 유지한다.

## Handoff 조회와 promotion

사용자가 Handoff를 명시적으로 요청한 경우에만 exact Claim 또는 unambiguous latest history를 읽는다.

```bash
"$HOME/.local/bin/jhw-control-host" task handoff --task <tsk-id> [--claim <released-handoff-claim-id>]
```

12 KiB fixed-six-section 결과만 보여주며 다른 history/session을 자동 확장하지 않는다.

Temporary Task를 verified Issue로 승격하라는 요청에는 Task ID를 보존한다.

```bash
"$HOME/.local/bin/jhw-control-host" task promote --task <tsk-id> \
  --repo-path <absolute-checkout-root> \
  --issue-url https://github.com/<owner>/<repo>/issues/<number>
```

다른 Task에 이미 매핑된 Issue, Project membership/checkout mismatch, source mismatch에서 멈춘다. merge/supersede를 자동 결정하지 않는다.
