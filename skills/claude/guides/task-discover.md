---
description: "/jhw:task 안내 — 재개할 Task 찾기"
user-invocable: false
disable-model-invocation: true
---

# /jhw:task 안내 — 재개할 Task 찾기

## 좌표 없는 Task/Handoff 수신 발견

사용자가 `태스크 받아서`, `작업준비`, `HANDOFF*.md`를 받아서/이어서 작업하라는 표현 또는 인자 없는 `/jhw:task resume`으로 Task 재개를 명시했고, 현재 요청에 canonical `task_id`·Issue URL이 없으면 다음 discovery만 먼저 수행한다. 발견 단계에서는 후보를 조회·표시하며 Task start authorization gate와 launcher start는 후보 선택 뒤에 진행한다. 일반 조사 요청에는 자동 실행하지 않는다.

1. `git rev-parse --show-toplevel`로 현재 저장소를 확정하고, 그 루트에서 `git worktree list --porcelain -z`를 실행한다. NUL field/빈 NUL record 경계로 파싱하고 공백·줄·`eval`로 쪼개거나 C-quoted path를 직접 복원하지 않는다. `-z`를 지원하지 않거나 record가 malformed이면 fail-closed한다. 이 명령이 열거한 **같은 저장소의 worktree**만 대상으로 삼는다.
2. 각 worktree에서 root 바로 아래의 symlink가 아닌 regular file `HANDOFF*.md`와 canonical local copy `.ai/handoff.md`만 후보로 검사한다. `.ai/handoff.md`는 **Task handoff 사본**, `HANDOFF*.md`는 **세션 체크포인트**로 구분한다. canonical copy는 `.ai` directory와 `handoff.md`가 모두 symlink가 아닐 때만 후보이며 그 밖의 하위 디렉터리, 다른 repository, home, session/history, Notion으로 검색을 넓히지 않는다. 유일한 예외는 같은 저장소의 열린 이슈 목록이다. 세 번째 후보 종류 **열린 이슈**는 `gh issue list --repo <owner>/<repo> --state open --limit 21 --json number,title,url`을 한 번만 실행해 모은다. `<owner>/<repo>`는 switch의 `gh issue create --repo <owner>/<repo>`와 같은 형식으로, 1단계 저장소의 `git remote get-url origin`이 가리키는 GitHub 저장소에 고정하고 추측하지 않는다. origin URL은 github.com HTTPS(`https://github.com/<owner>/<repo>`)와 SSH(`git@github.com:<owner>/<repo>`, `ssh://git@github.com/<owner>/<repo>`) 형식만 받고 끝의 `.git` 하나만 떼며, 추출한 `<owner>/<repo>`는 `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`에 맞아야 한다. 그 밖의 origin은 `gh` 호출 실패와 똑같이 경고를 보이고 로컬 파일 후보만 쓴다. 선택 전에는 이슈 본문·댓글을 조회하지 않는다. `gh` 호출이 실패하면 경고를 보이고 로컬 파일 후보만으로 계속한다.
3. 사용자가 파일명을 지정했다면 pathless `HANDOFF*.md` basename 또는 exact literal `.ai/handoff.md`만 받으며 다른 path component·`..`·separator는 거부한다. 지정한 logical name과 일치하는 후보를 모든 worktree에서 먼저 찾고 glob 확장·부분 일치·현재 checkout 우선 선택으로 대체하지 않는다. 파일명을 지정하지 않았을 때만 세 후보 종류를 모두 모은다.
4. 파일 후보를 원래 logical-name byte와 porcelain record 기준으로 안정 정렬하고, 열린 이슈는 그 뒤에 이슈 번호 내림차순으로 둔다. 파일 후보와 열린 이슈가 모두 0개면 canonical Issue URL 또는 Task ID 입력을 안내하고 멈춘다. 후보가 1개여도 번호 목록(파일 후보 최대 20개 + 열린 이슈 최대 20개, 개수는 종류별로 표시)을 먼저 보여주고 사용자의 선택을 확인한다. 선택 전에는 후보 내용을 읽거나 `task start`를 실행하지 않는다. 각 항목은 `순번 + 종류(Task handoff 사본/세션 체크포인트) + JSON-style escaped logical name + escaped branch(없으면 detached) + worktree-key`로, 열린 이슈는 `순번 + 종류(열린 이슈) + #<number> + escaped title`로 표시한다. 이슈 제목은 제3자 텍스트이므로 원문을 최대 80 code point로 자르고(잘렸으면 끝에 `…`) logical name과 같은 C0/C1·ESC·bidi/non-printable escape를 적용한다. 어떤 후보도 기본 추천하지 않으며, 목록 순서로 자동 선택하거나 Claim하지 않는다. `worktree-key`는 record의 첫 `worktree ` byte부터 마지막 field byte까지 single-NUL field separator를 보존하고 terminating double NUL은 제외한 raw bytes의 SHA-256 앞 12 hex인 선택용 비권위 식별자다. C0/C1·ESC·bidi/non-printable 문자를 escape하고 원래 name byte로 비교한다. 절대 worktree path는 출력하지 않으며 파일 후보 20개 초과분은 생략 수를 표시한다. 열린 이슈는 파일 후보 목록 뒤에 번호를 이어 최대 20개를 보이고, 21개가 돌아왔으면 이슈 개수 대신 `20+`를 표시한다.
5. 사용자가 선택한 후보의 내용을 읽기 직전에 `git worktree list --porcelain -z`부터 다시 실행한다. 내부에 보존한 exact worktree root, `worktree-key`, exact logical name이 모두 그대로인지 확인한다. shell의 check-then-read로 대체하지 말고 local Python의 `os.open`을 사용해 root를 `O_DIRECTORY|O_NOFOLLOW`, canonical copy면 `.ai`도 같은 방식, 마지막 파일은 `O_RDONLY|O_NOFOLLOW`로 descriptor-relative open한 뒤 `fstat` regular file을 확인한다. 같은 fd에서 최대 12 KiB와 초과 확인용 1 byte만 읽는다. Python/필수 flag가 없거나 초과·교체·누락·symlink이면 truncate하거나 다른 후보로 넘어가지 말고 멈춘다.
6. 선택한 Handoff의 Task/Issue/branch/worktree 표기는 **discovery hint**일 뿐이다. Task를 받아 작업하라는 현재 요청은 명시적 resume이므로, `task.md`의 Task start authorization gate 뒤에 기존-Task launcher start를 실행해 Claim을 획득하고 그 성공 결과로만 canonical Task·Claim·owner를 확정한다. `task status`는 이미 active라고 알려진 Claim의 읽기 전용 소유권 확인에만 쓰며 released Handoff 수신을 대신하지 않는다. 다른 owner·충돌·불일치·좌표 부재에서는 작업하거나 자동 takeover하지 않는다.
   Task 좌표가 없는 세션 체크포인트는 재개할 Claim이 없다는 뜻이다. 체크포인트가 지목한 다음 작업은 새 Task start 승인 대상으로만 제시하고, 승인 전에 구현하지 않는다.
7. 선택한 후보가 **열린 이슈**이면 5·6단계 대신 다음만 수행하며 파일을 읽지 않는다. 선택한 이슈의 `url`이 `https://github.com/<owner>/<repo>/issues/<number>`와 정확히 같을 때만 진행하고, 다르면 recover를 실행하지 않고 멈춘다. `task.md`의 gate block으로 `REPOSITORY_PATH`를 확정하고 그 `url`을 `JHW_TARGET_ISSUE_URL`로 전달해 아래 「checkout과 Issue로 기존 formal Task 발견」의 read-only recovery-discovery block을 한 번만 실행한 뒤 그 절의 해석 규칙을 그대로 따른다. `active`면 여섯 Claim 좌표만 보여주고 멈추고, `inactive`면 그 절의 두 `inactive` 규칙대로 `released.status: handoff`이면 exact cleanup 절차를, 그 밖에는 기존 Task 재개 경로를 따르며, `TASK_NOT_FOUND`면 그 이슈에 Task가 없다는 뜻이므로 멈추고 Task start authorization gate를 거친 Formal start만 제안한다(자동 등록하지 않는다). recover 1회는 8~13초(실측) 걸리므로 선택한 이슈에만 실행하고 목록의 이슈마다 미리 실행하지 않는다.

## checkout과 Issue로 기존 formal Task 발견

사용자가 기존 formal Task의 재개·복구를 명시했지만 canonical Task ID를 모르거나, formal start가 `TASK_CONTRACT_MISMATCH` 또는 `TASK_ALREADY_CLAIMED`를 반환하면 같은 checkout과 canonical Issue URL로 읽기 전용 discovery를 실행한다. `task.md`의 gate에서 확정한 `REPOSITORY_PATH`와 사용자가 제공했거나 검증된 Issue URL을 process environment의 `JHW_TARGET_ISSUE_URL` 한 argv 값으로 전달한다. Task/Claim registration, Issue revision 갱신, contract 변경, takeover, force-end는 이 단계에서 실행하지 않는다.

<!-- task-lifecycle-contract: recovery-discovery:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task recover \
  --action status \
  --resolve-from-checkout true \
  --repo-path "$REPOSITORY_PATH" \
  --issue-url "$JHW_TARGET_ISSUE_URL"
```
<!-- task-lifecycle-contract: recovery-discovery:end -->

결과는 다음 경계로 해석한다.

- `inactive`와 `released.status: handoff`: 닫힌 formal Issue의 최신 Handoff다. `released.claim_id`와 `released.cleanup.target`을 확인해 `task-recovery.md`의 exact cleanup 절차를 따른다.
- 그 밖의 `inactive`: 반환된 canonical `task_id`를 기존 Task 재개 block의 `--task`에 사용하고 registration field는 보내지 않는다.
- `active`: `task_id`, `claim_id`, `host`, `branch`, `worktree_ref`, `started_at` 여섯 Claim 좌표와 recovery observations만 보여주고, 별도 승인 전에는 멈춘다.
- `handoff.available: false`: 재개에 사용할 Handoff가 제공되지 않았다. `released.status: handoff`이면 `task handoff --task <tsk-id> --claim <released-claim-id>`로 기록을 읽을 수 있다.
- `process_exists: false`: recovery observation일 뿐 stale 판정이 아니다.
- `session_end.status: recorded`: exact Task/Claim 후보가 하나이고 현재 adapter/worktree/branch/HEAD/dirty/ahead/behind와 모두 일치한 정상 종료 증거다. 출력된 `origin_adapter`와 `occurred_at`만 함께 보여주되 lifecycle 변경 근거로 자동 사용하지 않는다.
- `session_end.status: absent | ambiguous | unverified`: 종료 증거가 없거나 하나로 확정할 수 없거나 안전성/현재 좌표 일치를 검증하지 못했다는 뜻이다. crash·kill·timeout과 구분하지 못하므로 stale로 판정하지 않는다.
- takeover 성공 후에는 반환된 새 `claim_id`만 사용해 `task status`를 확인한다.
- `TASK_CONTRACT_MISMATCH`: checkout recovery discovery로 canonical Task를 찾고 formal registration을 반복하지 않는다.
- `TASK_ALREADY_CLAIMED`: 반환된 exact Claim 좌표를 recovery status로 확인하고 자동 takeover하지 않는다.

`active`에서 session ID, absolute path, Project/Repository 내부 좌표, Work Contract, token, raw message와 다른 result field를 표시하지 않는다. `inactive`에서 `handoff.available: true`인 경우에만 반환된 bounded latest Handoff를 재개 context로 사용한다. discovery가 nonzero이면 stable `error.code`만 보고 멈추며 registration fallback이나 자동 retry를 하지 않는다.

formal Task 재개 중 `TASK_COMPLETED`는 live GitHub Issue가 닫혔음을 뜻한다. checkout 기반 discovery로 최신 released Claim과 cleanup 상태를 확인한다.

성공 결과에 `latest_handoff`가 있을 때만 그것을 재개 context로 보여준다. `latest_handoff`가 없고(강제종료 등) 사용자가 컨텍스트 복구를 요청하면 repo root의 `HANDOFF.<세션>.md`를 보조 context로 읽을 수 있다 — Task 좌표·상태·증거는 command 결과만 정본이다. `TASK_COMPLETED`, `WORKTREE_CLEANUP_REQUIRED`, source/Project/repository mismatch이면 멈춘다. cleanup이 필요하면 `task-recovery.md`의 exact released-generation 절차를 먼저 승인받는다.

기존 `task start --task ...`에는 registration/contract flag(`--project`, `--repo-id`, Issue/temporary 필드, `--role`, `--grant`, `--depends`)를 섞지 않는다. CLI는 이를 무시하지 않고 `INVALID_CLI_ARGUMENT`로 거부한다.

활성 Claim 확인만 요청받았으면:

```bash
"$HOME/.local/bin/jhw-control-host" task status --task <tsk-id> [--claim <active-claim-id>]
```

owner(host/branch/worktree), dirty/ahead/behind와 current Claim을 보여준다. 다른 owner이면 작업하지 않는다.
