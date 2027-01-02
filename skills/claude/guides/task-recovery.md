---
description: "/jhw:task 안내 — recovery와 정리"
user-invocable: false
disable-model-invocation: true
---

# /jhw:task 안내 — recovery와 정리

status의 `session_end`는 `recorded | absent | ambiguous | unverified`만 해석한다. `recorded`는 이전 native Claude/Codex 세션이 현재 live Git 좌표에서 정상 종료됐다는 bounded advisory evidence이므로 사용자에게 그 사실과 기존 `takeover`/`force-end` 선택지가 있음을 설명할 수 있다. 이때 `occurred_at`에 한 번 끝났다는 뜻일 뿐이며, 같은 세션이 그 뒤 다시 열려 Claim을 계속 잡고 있을 수 있다는 것도 함께 알린다. 한 Claim에서 정상 종료가 두 번 이상 기록되면 `ambiguous`가 된다. 그러나 이 값이나 `process_exists: false`만으로 action을 고르거나 실행하지 않는다. `absent`, `ambiguous`, `unverified`이면 정상 종료를 주장하지 않는다. 어떤 경우든 아래 mutation command는 대상 좌표를 보여준 뒤 **각 실행 직전에 받은 별도 승인**이 있어야 한다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <active-claim-id> --action force-end
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <active-claim-id> --action takeover \
  --origin-adapter <claude|codex|gemini|opencode> --session <new-session-id>
```

Takeover 성공 시 반환된 새 `claim_id`로 `task status`를 다시 확인한다. old ID를 재사용하지 않는다.

takeover는 direct target mapping을 먼저 완전 검증한다. 명백히 무관한 missing mapping은 차단하지 않지만 같은 Task, lexical/physical path alias, 같은 repository+branch, invalid direct target, removed checkout 재등장은 fail-closed한다. status의 `process_exists: false`나 SessionEnd journal만으로 takeover를 승인하거나 실행하지 않는다.

반대로 active Claim은 남아 있는데 host mapping이 아예 없으면(`recover --action status`의 `worktree_mapped: false`와 `task status`의 `WORKTREE_NOT_MAPPED`) `finish`와 `takeover`는 거부되고, 그 Claim은 위 `force-end`로 끝낸다. Claim의 host가 이 호스트이고, 같은 Task의 `removed`가 아닌 다른 mapping이 없고, 그 `worktree_ref` 자리에 아무것도 없을 때만 성공하며 history에 `outcome: worktree_unmapped`가 남는다. 그 자리에 checkout이 없고 이 Claim을 가진 session이 작업을 계속하려는 경우에는 끝내지 않고, 승인된 재개로서 같은 session·adapter의 `task start --task`를 실행하면 mapping과 checkout이 다시 만들어진다. 재개하거나 `force-end` 뒤에 새로 시작하기 전에 source 저장소의 `git worktree list`에 그 `worktree_ref` 경로나 Claim의 branch가 남아 있는지 확인한다. 남아 있으면 `task start`가 `COMMAND_FAILED`로 실패하고, 재개였다면 mapping이 `pending-create`로 남아 `force-end`도 `WORKTREE_CREATE_PENDING`으로 거부된다. checkout이 다른 곳으로 옮겨졌다면 등록을 지우지 말고 멈춰서 그 위치를 보여준다. 폴더만 지워진 것이 확실하면 승인을 받아 `git worktree remove <그 경로>`로 그 등록만 지운 뒤 시작한다. 이미 `pending-create`가 됐어도 등록을 지운 뒤 같은 `task start --task`를 다시 실행하면 풀린다. `git worktree prune`은 관련 없는 다른 등록까지 지우므로 쓰지 않는다. `force-end`도 다른 곳으로 옮겨진 checkout은 검사하지 못하므로, 그 승인을 받기 전에 남은 작업이 없는지 해당 저장소의 branch와 `git worktree list`로 확인해 함께 보여준다.

Claim은 release됐지만 exact host mapping만 남고 checkout은 사라졌다면, takeover와 별개의 **실행 직전 사용자 승인**을 받은 뒤 status/error가 반환한 세 좌표를 그대로 사용한다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover \
  --task <tsk-id> --expect <released-claim-id> \
  --action repair-mapping --worktree-ref <exact-worktree-ref>
```

이 action은 host-global mutation lock에서 committed Task/Claim history와 mapping snapshot을 대조하고 exact checkout 부재를 증명한 뒤 CAS로 mapping을 durable `removed` tombstone으로 바꾼다. Claim lifecycle은 수정하지 않는다. 세 좌표를 path, session, Handoff, transcript에서 추측하지 않으며 Registry/worktree state를 직접 삭제·편집하지 않는다. `WORKTREE_MAPPING_REPAIR_UNSAFE`이면 reason을 보고 멈춘다. 성공의 `mapping_changed: false`는 이미 같은 tombstone이어서 재시도가 idempotent였다는 뜻이다.

이미 release된 Claim generation의 cleanup은 exact history ID로만 실행한다. 대상 Task와 released Claim 및 작업본을 보여준 뒤 실행 직전에 별도 사용자 승인을 받는다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <released-claim-id> --action cleanup
```

exact `pending-remove`는 cleanup이 재개하는 상태다. active successor/cross-host/coordinate mismatch, dirty worktree, source checkout에 통합되지 않은 commit, `pending-create`, 또는 다른 generation의 ambiguous pending state에서만 멈춘다. 파일 삭제나 새 Claim으로 우회하지 않는다. cleanup은 worktree HEAD가 Task branch의 upstream 추적 ref(없으면 시작 기준 commit)보다 앞선 commit이 없거나 source checkout의 현재 attached branch에서 도달 가능하면 병합된 것으로 보고, commit 수와 무관하게 제거한다. remote에서만 병합되고 추적 ref가 사라졌다면 source checkout branch를 먼저 갱신해야 하며(별도 승인), local Task branch는 cleanup 뒤에도 남는다. `WORKTREE_UNPUSHED`는 이 cleanup 경로에서만 보인다 — 아직 병합되지 않았거나 source checkout이 detached인 것이므로, 병합과 checkout 상태를 확인하고 다시 실행한다. `task finish`는 이 코드를 표면화하지 않고 `worktree_removed: false`와 `cleanup_error`만 반환하므로, 사유를 알려면 위 cleanup을 실행한다.

닫힌 formal Issue의 최신 `handoff` 또는 `force-ended`에 `cleanup.target: matched`가 표시되면 위 `--action cleanup`으로 정리한다. 현재 GitHub Issue가 닫혀 있고, active Claim이 없어야 하며, exact released Claim과 mapping이 일치해야 한다. `handoff`는 기록된 HEAD가 source checkout의 attached branch에 통합돼 있어야 한다. HEAD를 저장하지 않은 `force-ended` 기록은 조회와 정리 시 작업본에서 관측한 HEAD로 통합 여부를 검증한다. 이동 뒤 재시도할 때도 보관본의 HEAD와 파일 상태를 다시 확인한다.

조회와 이동 직전에는 추적·미추적 변경과 FIFO·소켓 같은 특수 파일을 확인한다. Git 무시 파일은 작업본과 함께 보관한다. `handoff`의 미추적 `.ai/handoff.md`는 Registry에 커밋된 사본과 바이트가 같아야 한다.

보관 정리는 같은 파일시스템에서 작업본 전체를 작업본 루트의 `.handoff-archive/<archive_ref>`로 원자적으로 옮긴다. 검사 직후 생성된 파일도 디렉터리와 함께 보존된다. 성공 결과의 `cleanup_policy: handoff-archive`와 `archive_ref`는 보관된 released Claim을 나타내며, `removed: true`는 기존 작업 경로가 비워졌음을 뜻한다. 보관본은 detached HEAD로 남고 Task branch와 Registry Handoff·Claim history는 보존된다. 같은 Claim으로 재시도하면 이동 완료와 Git 등록을 확인한다. 보관본 폐기는 별도 운영 단계다.

inactive discovery의 `released.available: true`는 timestamp 동률이 없는 exact latest released generation을 다시 exact history로 결속한 결과다. `registry_head`, `history_sha256`, `cleanup.snapshot_sha256`, `cleanup.source_ref`, `cleanup.source_head`, `cleanup.worktree_head`는 private cleanup manifest를 만드는 frozen 좌표이며 삭제 허가 자체가 아니다. `cleanup.target`이 `matched`가 아니면 proof cleanup을 만들지 않는다.

non-ancestor history를 정리할 때만 별도로 검토·보존한 private manifest를 명시한다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <released-claim-id> \
  --action cleanup --cleanup-proof <absolute-private-manifest.json>
```

`historical-exact-patch-v1`은 pinned Repository record의 `repository_slug`와 source origin fetch/push URL·remote default ref를 먼저 결속하고, worktree의 전체 non-integrated linear suffix(최대 32)가 source HEAD의 서로 다른 ancestor commit에 같은 순서로 존재하며 각 commit의 전체 old/new blob OID·mode·type·raw path bytes tuple이 exact 1:1임을 뜻한다. patch-id만 같거나 일부 commit만 대응하면 허용하지 않는다. 통합 뒤의 후속 변경과 revert는 허용하므로 현재 파일 내용 동일성 증명은 아니다. manifest와 bundle은 current-user regular `0600`, 부모 directory는 `0700`이어야 하며 full bundle 복원·연결성과 ignored artifact 전수 bytes/hash/mode/별개 inode를 검증한다. 성공해도 task branch와 외부 backup은 보존한다.

`pending-remove-equivalent`는 private proof와 frozen Registry/history/mapping/source/worktree/inventory를 묶은 삭제 intent다. 같은 proof를 명시한 cleanup만 재개할 수 있다. 이 lifecycle을 모르는 이전 도구는 fail-closed하며, rollback된 도구에서는 복구 전 다른 worktree 작업도 잠시 막힐 수 있다.
