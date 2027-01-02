---
description: "/jhw:task 안내 — 오류 코드와 결과 해석"
user-invocable: false
disable-model-invocation: true
---

# /jhw:task 안내 — 오류 코드와 결과 해석

## 결과 해석

다음 코드의 규칙은 다른 파일에 있다. 그 파일을 읽고 따른다.

| 코드 | 규칙이 있는 곳 |
|---|---|
| formal start의 `TASK_CONTRACT_MISMATCH`(이미 등록된 Task가 있고 보낸 계약이 저장된 계약과 다름), `TASK_NOT_FOUND` | `task-discover.md` |
| `TASK_CONTRACT_MISMATCH`, `TASK_CONTRACT_REQUIRED`, `TASK_CONTRACT_ACTIVE`, `RESOURCE_AUTHORITY_MISMATCH`, `RESOURCE_AUTHORITY_UNSUPPORTED`, `PARENT_ROLE_DEMOTION_BLOCKED` | `task-create.md`의 「Work Contract 구성과 migration」 |
| `TASK_COMPLETED`, `WORKTREE_CLEANUP_REQUIRED` | `task.md`의 「기존 Task 재개」. 정리는 `task-recovery.md` |
| `WORKTREE_CREATE_PENDING` | `task-recovery.md` |
| `GUARD_PROTOCOL_MISMATCH` | `task-guard.md` |

- `OS_CREDENTIAL_STORE_LOCKED`: 자격증명 저장소가 잠겨 launcher가 명령을 실행하기 전에 멈췄다. 사용자가 자기 터미널에서 `"$HOME/.local/bin/jhw-control-host" unlock`을 한 번 실행한 뒤 같은 명령을 다시 실행한다. 비밀번호를 터미널에서 직접 입력해야 하므로 agent 셸에서 대신 실행하지 않는다. `error.action`이 `jhw-control-host unlock`이 아닌 다른 오류에는 이 절차를 쓰지 않는다.
- `REPOSITORY_CREDENTIAL_UNAVAILABLE`: launcher가 `gh`에 저장된 GitHub 로그인을 쓸 수 없어 명령을 실행하기 전에 멈췄다. 로그인이 없거나 거부된 경우, GitHub에 연결하지 못한 경우, 활성 계정이 launcher에 설정된 소유자가 아닌 경우가 모두 이 코드다. `env -u GITHUB_TOKEN -u GH_TOKEN gh api rate_limit`으로 가린다(launcher도 이 두 변수를 빼고 `gh`를 부른다). `HTTP 401`이거나 `gh auth login`을 실행하라고 나오면 사용자가 자기 터미널에서 `error.action`의 `gh auth login` 명령을 실행한 뒤 같은 명령을 다시 실행한다. 연결 오류이면 다시 로그인하지 않고 연결이 돌아온 뒤 같은 명령을 다시 실행한다. 정상이면 같은 변수를 뺀 `gh auth status --hostname github.com`의 활성 계정을 사용자에게 알리고, 계정을 바꾸는 일은 사용자가 자기 터미널에서 한다.
- `CHECKOUT_REMOTE_MISMATCH`: checkout의 `origin`이 Repository Record나 `repository register`에 준 `--slug`와 다르거나, `origin`의 fetch 주소와 push 주소가 서로 다른 저장소를 가리킨다. `git remote get-url --all origin`과 `git remote get-url --push --all origin`이 의도한 저장소 하나를 가리키는지, `--repo-path`와 `--slug`가 의도한 값인지 확인한다. 주소를 바꾸기 전에 사용자에게 확인한다. Issue URL의 저장소가 다르면 `ISSUE_REPOSITORY_MISMATCH`가 난다.
- `WORKTREE_MAPPING_AMBIGUOUS` + `removed_checkout_present`: `worktree_ref`의 removed tombstone 경로에 checkout이 다시 생긴 상태다. 해당 ref의 실제 사용 여부를 확인하고 격리·정리한다.
- `WORKTREE_MAPPING_AMBIGUOUS` + `mapping_target_invalid`: `worktree_ref`가 가리키는 path 또는 repository identity가 없거나 안전한 디렉터리가 아니다. 해당 mapping target을 복구한다.
- `WORKTREE_MAPPING_AMBIGUOUS` + `mapping_duplicate`: `worktree_ref`가 takeover 대상과 Task·path·repository/branch 좌표를 중복하거나, mapping 없는 Claim을 force-end할 때 같은 Task의 다른 mapping이 남아 있다. 표시된 중복 mapping을 해소한다.
- `WORKTREE_NOT_MAPPED` + `error.conflicting_claim`: checkout 기준 조회가 이 Claim의 mapping을 찾지 못해 멈췄다. 조회하려던 Task와 다른 Task일 수 있다. 여섯 좌표만 보여주고, 그 Claim의 recovery status를 확인한 뒤 별도 승인을 받아 처리한다.
- `WORKTREE_NOT_MAPPED` + `unmapped_checkout_present`: mapping은 없지만 Claim의 `worktree_ref` 자리에 디렉터리가 남아 force-end를 거부했다. 삭제하지 말고 그 디렉터리의 미커밋 변경과 commit부터 확인한다.
- `WORKTREE_MAPPING_REPAIR_UNSAFE` + `repair_checkout_present`: 정확한 repair 대상 checkout이 아직 존재한다. 삭제나 강제 전환 없이 해당 checkout의 작업 상태를 먼저 확인한다.
- `WORKTREE_MAPPING_REPAIR_UNSAFE` + `repair_checkout_unsafe`: 정확한 repair 대상 경로가 symlink 등 안전하지 않은 형태다. 경로의 실제 형태를 확인하고 자동 repair를 중단한다.
- `WORKTREE_MAPPING_REPAIR_UNSAFE` + `repair_lifecycle_uncertain`: mapping이 create/remove 중간 상태다. 해당 lifecycle 복구 절차를 먼저 수행한다.
- `WORKTREE_MAPPING_REPAIR_UNSAFE` + `repair_state_changed`: 검사와 CAS 사이 mapping bytes가 바뀌었다. 새 상태를 다시 진단하고 이전 요청을 재사용하지 않는다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `scope_unsupported`: merge/root/empty/복잡한 DAG, 32 commit 초과, symlink/gitlink/특수 객체처럼 v1 범위 밖이다. 자동 완화하지 않는다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `patch_mismatch`: 전체 commit 대응 또는 exact old/new tuple이 다르다. patch-id나 일부 일치로 우회하지 않는다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `integration_untrusted`: source ref/remote default branch 또는 integration ancestor·순서를 신뢰할 수 없다. trusted source checkout을 복구한다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `backup_invalid`: manifest/full bundle/ignored artifact의 owner·mode·hash·bytes·inode·inventory·복원 검증이 실패했다. worktree와 branch를 유지하고 backup을 다시 만든다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `snapshot_changed`: Registry/history/mapping/ref/HEAD/worktree/inventory가 frozen proof 또는 최종 fence에서 바뀌었다. 기존 proof를 재사용하지 않고 새 discovery부터 다시 시작한다.
- `LOCK_CONTENDED` + `registry_state_lock`이면 같은 호스트의 Registry writer가 최대 30초 대기 뒤에도 실행 중인 것이다. optional `lock_holder`의 `command`, `acquired_at`, `elapsed_ms`, `pid_state`만 보고하며 `registry.lock`을 삭제하거나 holder를 자동 종료하지 않는다.
- board 명령이 배포 복구 guard 때문에 멈추면 guard는 그대로 보존된다. guard를 지우거나 board state를 reset하지 말고 `skills/claude/board.md`의 배포 복구 guard·손상 복구 절차를 따른다.
  - `BOARD_RECOVERY_REQUIRED` + `recovery_guard_active`: guard가 걸린 board라 일반 진입·update·unregister·reset이 멈췄다. + `recovery_guard_state_unproven`: 손상 state에서 guard 부재를 증명하지 못해 reset이 멈췄다. + `recovery_requires_exclusive`: proof를 낸 recovery 진입(`with`·acquire)이 exclusive 모드가 아니다.
  - `RECOVERY_PROOF_MISMATCH` + `recovery_proof_mismatch`: proof가 guard의 board·transaction·manifest·generation·token과 다르다.
  - `HOLDER_MISMATCH` + `recovery_holder_session_mismatch`, `recovery_holder_not_exclusive`, `recovery_holder_untracked`, `recovery_holder_not_live`: arm·clear를 부른 holder가 같은 session의 live exclusive holder가 아니다.
- Guard hook 판정의 `GUARD_UNAVAILABLE` + `registry_state_lock`이면 다른 Registry writer(control 명령이나 다른 Guard 평가)가 `registry.lock`을 Guard 대기 5초보다 오래 쥔 것이다. enforce 모드는 거부하고 observe 모드는 관찰 기록에 남긴 뒤 허용한다. observe 모드는 잠금 없이 먼저 읽고, 결과가 `GUARD_UNAVAILABLE`이나 `GUARD_RESOURCE_AUTHORITY_UNAVAILABLE`이면 잠금을 얻어 다시 읽는다. 이 결과는 그 두 번째 읽기가 잠금을 얻지 못했다는 뜻이며, 첫 읽기의 원인은 기록에 남지 않는다. 기록이 바뀌는 중이었을 수도 있고 등록되지 않은 보드처럼 원인이 그대로일 수도 있다. `registry.lock`을 삭제하거나 holder를 종료하거나 Guard 상태를 reset하지 말고, writer가 끝난 뒤 원래 동작을 다시 실행한다.
- Guard hook 판정의 `GUARD_DEADLINE_EXCEEDED`는 core의 PreToolUse 결정이 6,500 ms 안에 끝나지 않아 enforce가 거부한 것이다(observe는 허용하고 진단 파일에 `deadline` 행을 남긴다). 저장되는 값이 아니라 hook stdout에만 나온다. 느려진 원인(Registry·git·잠금 대기)을 확인하고 Guard 상태를 reset하지 말며, 원인이 풀린 뒤 원래 동작을 다시 실행한다.
- Guard request 전이에서 `LOCK_CONTENDED` + `guard_state_lock`이면 별도 `guard-requests.lock`을 다른 승인·소모·완료 전이가 사용 중인 것이다. Guard state를 reset·삭제하거나 Registry lock 문제로 해석하지 말고, 진행 중인 전이가 끝난 뒤 원래 동작을 다시 평가한다.
- exit `0` + `journal_warning.code=JOURNAL_WRITE_FAILED`: lifecycle은 이미 성공했다. 재시도하지 말고 measurement gap만 보고한다.
- exit `4`: Claim conflict/mismatch/not found. 자동 takeover 금지.
- exit `75`: Registry dirty/diverged 또는 lock contention/acquisition timeout. stop; 자동 retry/rebase/force 금지. Lock helper spawn/setup/acquire 실패는 일반 command `1`, preflight NO-GO `78`이다.
- resolver `task start`/`task finish`가 `REGISTRY_MOVED_DURING_READ`를 반환하면 자동 재실행 없이 멈추고 보고한다. 수동 재실행 안내는 `status`, `handoff`, `assert-owner`, `recover --action status` 읽기 전용 명령에만 제한한다. 읽기 전용 명령에서 반복되면 쓰기가 계속 들어오는 것이니 한가한 시점에 다시 본다.
- `error.reason`은 같은 code 안에서 조치가 갈리는 축이다. 자동 overwrite나 finish 재실행을 하지 않는다.
- `SENSITIVE_DATA_REJECTED`는 content flag·outcome·validation·Handoff 필드에 현재 환경의 보호된 secret 값, 명령의 operational path와 같은 보호 경로, 또는 그 밖의 절대 경로가 포함됐다는 뜻이다. `/tmp/x.log`, `/dev/null`, `/usr/bin/git`, `~/.claude/a`, `file://` 주소, Windows 절대 경로가 모두 걸리므로, 내기 전에 저장소 상대 경로나 말로 된 설명으로 바꾼다. `docs/a.md`, `src/*.ts`, `https://github.com/a/b`, `/jhw:save`는 걸리지 않는다. `/`로 시작하는 명령 이름은 콜론이 있을 때만 걸리지 않으므로 `/resume`은 걸린다. 상대 경로나 주소라도 `/` 바로 앞이 `*`·`=`·`#`·`}` 같은 기호이면 걸린다(`skills/*/SKILL.md`, `https://github.com/a?next=/b`). 긴 hex 식별자나 셸 문법을 일반 거부 규칙으로 추측하지 않는다.
- `SENSITIVE_DATA_REJECTED` + `field_outcome`·`field_source_task_revision`·`field_progress`·`field_failures`·`field_next_step`·`field_related_adr_and_evidence`·`field_validation_<순번>`·`field_integration_validation_<순번>`: `task finish`나 `completion-ready`에서 처음 걸린 필드다. 순번은 빈 값을 빼고 그 flag를 적은 순서로 1부터 센다. 기록을 바꾸기 전에 거부했으므로, 그 필드를 고친 뒤 같은 명령을 다시 실행하는 것은 자동 재시도·재실행 금지의 예외다. 다른 필드는 아직 확인되지 않았을 수 있으니 함께 살핀다. 걸린 값은 오류에 나오지 않는다. reason이 없으면 입력별로 확인하고, 원인을 특정할 수 없으면 bounded 오류로 보고한다.
- completion-ready의 각 `--integration-validation`과 finish의 각 `--validation`은 별도로 UTF-8 512 bytes 이하이어야 한다. 초과는 sensitive-data 판정이 아니라 completion/finish schema 오류다.
- `HANDOFF_RETRY_CONFLICT` + `git_identity_changed`·`dirty_delta_changed`: worktree가 커밋된 Handoff 증거(branch·head_sha·ahead·behind·dirty delta)에서 움직인 것이다. **커밋된 Handoff가 정본**이므로 새 commit·파일 변경은 되돌린 뒤 커밋된 같은 필드로 사용자가 승인한 새 요청에서 재시도한다. 작업을 유지하려 하거나 upstream 이동 때문에 되돌릴 수 없으면 completed/abandoned release 후 새 Claim에서 이어가며 handoff retry로 우회하지 않는다.
- `HANDOFF_RETRY_CONFLICT` + `legacy_dirty_evidence_ambiguous`: 구 포맷 증거이므로 기존 것을 overwrite하지 않고 새 Handoff를 생성한다.
- `HANDOFF_RETRY_CONFLICT` + `handoff_metadata_mismatch`·`retry_fields_changed`: 요청이 커밋본과 다르므로 커밋된 필드·좌표 그대로 사용자가 승인한 새 요청에서 재시도한다.
- `HANDOFF_RETRY_CONFLICT` + git-state 파스 계열 `invalid_git_state_line`·`duplicate_git_state_key`·`unexpected_git_state_key`·`missing_git_state_key`·`invalid_git_state_count`·`missing_git_identity`·`invalid_dirty_digest`: 커밋된 Handoff Git-state 증거 자체 손상이므로 멈추고 손상된 정본을 별도로 복구·수정한다.
- `WORKTREE_DIRTY` + `handoff_copy_not_plain_file`: 로컬 `.ai/handoff.md`가 regular file인지 확인할 수 없다. 작업본을 보존하고 사본 상태를 확인한다.
- `WORKTREE_DIRTY` + `handoff_copy_mismatch`: 로컬 사본이 Registry Handoff와 다르다. 사본을 보존하고 달라진 내용을 확인한다.
- `handoff_residue`는 보관 전 파일 유형 확인에서 차단됐음을 나타낸다. discovery의 `cleanup.dirty_files`는 확인된 상대 경로를 최대 16개 표시한다. 같은 사유의 `WORKTREE_DIRTY`가 나오면 작업본을 보존하고 해당 파일을 확인한다.
- `worktree_head_changed`는 현재 HEAD와 released 기록이 다를 때 표시한다. 두 HEAD와 통합 상태를 확인한다.
- `worktree_dirty`는 추적·미추적 변경이 차단했음을 나타낸다. 작업본의 Git 상태를 확인한다.
- `mapping_changed`는 discovery가 mapping 변경을 감지했음을 나타낸다. 읽기 전용 discovery로 현재 상태를 확인한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `legacy_cleanup_pending`은 이전 일반 제거 절차가 대기 중인 상태다. 읽기 전용으로 mapping과 작업본을 확인하고 보관 전환 판단을 보류한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `released_status`: released Claim 상태가 요청한 정리 방식을 허용하지 않는다. 닫힌 formal Issue의 최신 `handoff`와 `force-ended`는 `task-recovery.md`의 보관 정리 절차를 따른다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_issue_open`: GitHub Issue가 열려 있다. 이동 전 재개라면 같은 live checkout을 증명해 대기 상태를 해제한다. 이동 후라면 정확한 보관본과 Git 등록을 확인해 남은 상태 기록을 완료한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_issue_unverified`: live Issue의 상태 검증 경로가 없다. 설치된 control 연결을 확인한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_archive_registration`: 보관 이동의 Git 등록을 확인할 수 없다. 두 경로와 Git 등록을 읽기 전용으로 조사하고 보관본을 유지한다. `git worktree repair`가 같은 저장소의 다른 작업본에도 영향을 줄 수 있으므로 등록 복구는 별도 승인으로 진행한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_git_operation`: 작업본에서 rebase, bisect 등 Git 작업이 진행 중이다. 해당 작업의 상태를 확인한 뒤 정리를 다시 승인받는다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_not_latest`·`snapshot_changed`: released Claim이 최신이 아니거나 검증 중 Registry·mapping·Git 상태가 바뀌었다. 읽기 전용 discovery로 현재 상태를 확인한다.
- `WORKTREE_UNPUSHED` + `integration_untrusted`: 정리할 작업본의 HEAD가 source checkout의 attached branch에 통합됐는지 확인한다.
- `INVALID_WORKTREE_INSPECTION` + `duplicate_dirty_files`: inspection이 중복 dirty entry를 반환한 상태다. 멈추고 읽기 전용 status를 재실행하며, 반복되면 Git status 자체를 조사한다.
- reason은 journal에도 `error_reason`으로 남아 사후 감사에서 같은 축을 쓴다.
- `COMMAND_FAILED`의 optional `error.detail`은 실패한 자식 process의 redacted `command`, nullable `exit_code`, optional 최대 512 UTF-8 bytes의 `stderr_head`만 담는다. 같은 값은 journal의 `error_detail`에 남는다. 이 필드로 실패 경계를 식별하되 `stderr_head`를 전체 stderr로 간주하지 않고, detail이 없으면 자식 명령을 추측하지 않는다.
- 다른 nonzero: stable `error.code`만 보고하고 secret/raw path를 출력하지 않는다.
