---
description: "/jhw:task 안내 — Guard 진단과 관찰 모드"
user-invocable: false
disable-model-invocation: true
---

# /jhw:task 안내 — Guard 진단과 관찰 모드

읽기 전용 진단은 Claim 없이 사용할 수 있다.

```bash
jhw-control guard status [--session <exact-session-id>]
jhw-control guard preflight
```

위 direct CLI 호출은 자체 read-only dispatch로 동작한다. TUI가 `Bash`/`exec_command`로 같은 text를 가로채 실행하는 경로는 실행 identity를 소유하지 않으므로 Plan 3 adapter가 identity-bound execution을 제공할 때까지 Claim-bound다. shell text, ambient `PATH`, alias/function, 또는 absolute-path 관례로 이 경계를 우회하지 않는다.

`guard status`는 protocol version, `enforce|observe` runtime mode, request/key 안전 상태, persisted request 상태별 count, Registry/Claim read availability, optional exact-session match, adapter coverage만 bounded 결과로 보여준다. raw request/command/path/key는 표시하지 않으며 손상 상태를 고치거나 만료 row를 정리하지 않는다. Plan 2에서 `claude|codex|gemini|opencode`의 prompt-origin·pre-tool blocking·execution-recheck는 모두 `pending`이며 loose file만 보고 installed로 간주하지 않는다.

`guard preflight`는 read-only GO/NO-GO 진단이다. key/state/Registry/protocol/mode가 안전하지 않거나 필수 adapter/execution coverage가 `pending`이면 bounded `NO-GO`와 stable `GUARD_UNAVAILABLE`(exit 78)를 반환한다. 기본 mode는 `enforce`다. 명시 env 설정은 exact `JHW_GUARD_MODE=observe`와 exact `JHW_GUARD_ALLOW_OBSERVE=true`를 함께 사용하며, 어떤 실패도 자동으로 observe로 강등하지 않는다.

호스트가 별도로 opt-in한 `$HOME/.config/jhw-control/guard-policy.json`의 exact `{version:1,mode:"observe"}`도 Guard 전용 관찰 모드를 선택한다. policy는 current-user-owned 단일 링크 regular `0600`이고 안전한 no-follow 부모 경로여야 한다. Guard 이벤트와 `guard status`/`guard preflight`에만 적용하며, 일반 CLI·credential launcher의 env-only 계약은 유지한다. 좌표 env가 하나라도 있으면 전체 env만 검증하며 private `control.env`와 섞지 않는다. 좌표 env가 전혀 없을 때만 명시 policy 아래의 안전한 data-only 11개 좌표를 사용한다. 명시 enforce와 policy observe가 충돌하거나 일부 env·unsafe policy이면 fail-closed다.

관찰 모드는 일반 Task/Claim 규칙 위반을 별도 versioned observe journal에 기록하고 permit을 발급하지 않는다. self-approval, 검사할 수 없는 실행 command, 읽을 수 없는 `tool_input`은 계속 차단한다. PreToolUse에서 Guard 자신의 실패(`GUARD_UNAVAILABLE`·`GUARD_PROTOCOL_MISMATCH`, 관찰 기록 쓰기 실패, 다른 Registry writer의 `registry.lock` 경합 `registry_state_lock`)는 self-approval 사전 검사가 clear일 때 관찰 기록에 남기고 허용하며, 기록 자체를 쓸 수 없으면 진단 파일 `guard-hook-diagnostics.v1.jsonl`에 `unrecorded_allow`만 남긴다. PreToolUse 결정이 6,500 ms 안에 끝나지 않으면(permit commit 전) enforce는 `GUARD_DEADLINE_EXCEEDED`로 거부하고 observe는 허용하며 `deadline` 행을 남긴다. core 밖의 실패(runner timeout, core crash)는 계속 차단한다. 첫 유효 hook composition만 기존 store를 보존하며 missing request store와 digest key를 준비하고, 읽기 전용 진단은 상태 파일을 만들지 않는다. `runtime_mode: observe`, `enforced: false`는 배선 및 관찰을 뜻하며 강제 보호 완료가 아니다.
