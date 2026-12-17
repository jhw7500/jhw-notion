---
description: Use when the user explicitly requests target-board occupancy, sharing, reservation, waiting, release, or board registry maintenance
argument-hint: "(register | update | unregister | list | status | acquire | release | extend | share | reserve | unreserve | wait | with | recover | recovery-arm | recovery-inspect | recovery-clear) <board-id>"
---

# /jhw:board — 타겟보드 점유·공유·예약

사용자가 보드 락 동작을 **명시적으로 요청했을 때만** 사용한다. 락은 advisory다 —
물리 접근을 차단하지 않으며, 강제력은 테스트 진입점을 `board with`로 통일하는
규율에서 나온다. 설계 정본: `docs/superpowers/specs/2026-08-22-board-lock-design.md`.

## 소유권 모델

`hld-`/`rsv-` 좌표 제시가 곧 권한이다(bearer). session은 관측 정보다. 좌표는
`board status`로도 공개되므로 이 모델은 접근 제어가 아니라 오타 방지 장치다.
**살아 있는(만료 전) 타 session 홀더·예약을 조작할 때만** `--cross-session true`를
명시해야 하며, 없으면 `HOLDER_MISMATCH` + `cross_session_flag_required`로 멈춘다.
만료·pid 사망 홀더에는 필요 없다.

boolean 옵션은 전부 **exact literal `true`**를 값으로 받는다
(`--claim-expired true`, `--accept-shortened true`, `--long-lease true`,
`--exclusive true`, `--cross-session true`).

secure host contract v5가 공개한 `board status`, `board acquire`, `board with`는 반드시
`"$HOME/.local/bin/jhw-control-host"`로 실행한다. 이 경로는 control.env의 non-secret
좌표만 읽고 credential provider를 호출하지 않는다. launcher 오류 시 raw CLI로
fallback하지 않는다. 나머지 관리 command는 아직 secure host 공개 범위가 아니다.

## 등록·조회

```bash
jhw-control board register <board-id> [--description <text>] \
  [--interface serial=/dev/ttyUSB0] [--interface ethernet=<ip>] --session <session-id>
jhw-control board update <board-id> [--description <text>] [--interface <type>=<address>] --session <session-id>
jhw-control board unregister <board-id> --session <session-id>
jhw-control board list [--after <board-id>]
"$HOME/.local/bin/jhw-control-host" board status [--after <board-id>]
"$HOME/.local/bin/jhw-control-host" board status <board-id>
```

interface type은 `ethernet|wireless|serial`. address는 표시용이며 자격증명을 넣지
않는다. `update`의 `--interface`는 목록 전체 교체다. `unregister`는 홀더·예약이
0일 때만 성공한다(`BOARD_NOT_EMPTY`). status의 생존·overstay 표시는 읽기 시점
계산이며 파일을 바꾸지 않는다. **상세(홀더·예약 좌표)는 단일 보드 조회
(`board status <board-id>`)만 반환**하고 전체 조회는 카운트 요약이다 — 상세의
예약 표시는 12개까지(`truncated`), session/purpose는 64자 표시 절단이며 좌표는
절단되지 않는다. 전체 `list`/`status`는 실제 CLI byte 예산까지 board-id 순으로
반환하며 `total_boards`와 `truncated`를 포함한다. `truncated: true`이면
`next_after`를 다음 호출의 `--after`에 그대로 전달해 이어서 읽는다. 커서가 사이에
삭제돼도 그 ID보다 큰 첫 보드부터 계속하며, 단일 보드 상세에는 `--after`를 쓰지
않는다. 각 페이지는 호출 시점의 새 registry snapshot이고 `total_boards`도 그 호출
시점의 전체 수다. 페이지 사이에 등록·삭제가 일어나면 전체 순회는 하나의 고정
snapshot과 일치하지 않을 수 있다.

## 점유·해제

```bash
"$HOME/.local/bin/jhw-control-host" board acquire <board-id> --mode exclusive|shared \
  (--for <90m|2h> | --until <offset-datetime>) --session <session-id> --purpose <text> \
  [--pid <n>] [--consume <rsv-id>] [--claim-expired true] [--accept-shortened true] [--long-lease true]
jhw-control board release <board-id> [--holder <hld-id>] --session <session-id>
jhw-control board extend <board-id> --holder <hld-id> --for <duration> --session <session-id> [--long-lease true]
jhw-control board share <board-id> --holder <hld-id> [--exclusive true] --session <session-id>
```

- exclusive는 단독, shared끼리 공존. 공존 안전 판단은 사람이 하고 `--purpose`가
  그 근거 자료다.
- lease는 12h 상한, `--long-lease true`로 72h까지(`BOARD_LIMIT_EXCEEDED` +
  `lease_too_long`). 예약 상한: 길이 24h(`reservation_too_long`), 시작 7일
  지평(`reservation_horizon`), 보드당 32건(`reservation_count`), 홀더
  16개(`holder_count`).
- `release`에 `--holder` 생략 시 자기 session 홀더가 정확히 1개일 때만 해제
  (0개 `HOLDER_NOT_FOUND`, 2개 이상 `HOLDER_AMBIGUOUS`).
- `extend`는 `max(now, granted_until)` 기준 가산이며 절대 단축하지 않는다. 예약과
  충돌하면 기존 grant를 보존한 채 `RESERVATION_CONFLICT` + `overlaps_reservation`으로
  멈춘다. 만료 후 연장은 허용되지만 `extended_after_expiry`로 표시·누적된다.
- `share --exclusive true`는 다른 홀더가 없고 남은 구간이 exclusive 기준 재펜싱을
  통과할 때만 성공한다. 소비 중인 예약이 shared면 `mode_mismatch`로 거부된다.
- bare acquire는 CLI가 즉시 종료되므로 `--pid`로 장수 프로세스를 명시하지 않으면
  생존 기반 자동 회수 대상이 아니다. 자동 회수가 확실한 경로는 `board with`뿐이다.

## 예약

```bash
jhw-control board reserve <board-id> --mode exclusive|shared \
  --from <offset-datetime> --to <offset-datetime> --session <session-id> --purpose <text>
jhw-control board unreserve <board-id> --reservation <rsv-id> --session <session-id>
```

예약은 acquire 시점의 펜싱으로 실현된다. "타인 예약"은 이번 호출이 `--consume`으로
제시하지 않은 모든 예약이다 — 자기가 만든 예약이라도 좌표 없이 acquire하면 막히는
것이 정상이다. 시작 시점이 충돌 예약 구간 안이면 `BOARD_RESERVED` +
`reservation_window_active`, 구간 도중 예약이 시작되면 기본 거부(`BOARD_RESERVED` +
`shortening_not_accepted`)이고 `--accept-shortened true`일 때만 그 시작 시각까지
단축 승인된다. 예약 등록 충돌은 `RESERVATION_CONFLICT`의 `overlaps_reservation` /
`overlaps_active_grant`로 갈린다.

`--consume <rsv-id>`는 예약 소비다: 요청 mode가 예약과 다르면 `mode_mismatch`,
`from` 이전이면 `reservation_not_started`, grant는 `min(now+for, 예약 to)`로
제한된다. 소비해도 예약은 `to`까지 남아 타인을 계속 펜싱하므로 일찍 release해도
같은 rsv-id로 재획득할 수 있다.

## 회수

자동 회수는 **pid 사망이 증거로 확정될 때만** 일어난다(reboot 경계는 boot_id로,
pid 재사용은 start_time으로 판정하고, 증거가 없으면 살아 있다고 본다). 만료는
overstay로 표시만 하며, 제거는 후속 acquire의 `--claim-expired true`가 **만료된
홀더만** 치우고 진입한다 — 충돌 오류의 `overstay_holder` reason이 그 판단 근거다
(`exclusive_holder` / `shared_holders_block_exclusive`는 만료 전 충돌).
`--claim-expired`는 홀더 충돌만 우회하며 **예약 펜싱은 절대 우회하지 못한다**.
`--consume`과의 병용이 예약자 본인의 정상 복구 경로다.

## 대기와 래퍼

```bash
jhw-control board wait <board-id> --mode exclusive|shared (--for <d> | --until <t>) \
  --session <session-id> --purpose <text> [--consume <rsv-id>] [--timeout <duration>]

"$HOME/.local/bin/jhw-control-host" board with <board-id> --mode exclusive|shared (--for <d> | --until <t>) \
  --session <session-id> --purpose <text> [--consume <rsv-id>] [--long-lease true] -- <command...>
"$HOME/.local/bin/jhw-control-host" board with <board-id> --use-holder <hld-id> --session <session-id> -- <command...>
```

- `wait`는 10초 간격 폴링으로 전 구간을 확보할 수 있을 때만 성공한다(단축 승인
  없음). BG로 실행하면 종료 시 task-notification으로 돌아온다.
- `with`는 **권장 진입점**이다: 정상 종료와 SIGINT/SIGTERM에서는 래퍼 pid를
  기록하고 signal을 자식에게 전달한 뒤 자식 종료를 기다려 release한다. 자식의
  stdio·exit code는 그대로 전파하며(JSON 봉투 밖 실행), 락 좌표 JSON 1줄은
  stderr로 나온다(기계 파싱은 `--json-fd <n>`). 다만 래퍼가 `SIGKILL` 또는 선택적
  OOM 종료로 먼저 사라지면 자식은 계속 실행될 수 있고, 다음 mutation은 죽은 래퍼
  pid를 근거로 홀더를 reap할 수 있다. 이때 살아 있는 자식과 새 홀더가 보드를 함께
  쓰는 물리 충돌 창이 생긴다. process group만으로 부모 사망 시 자식 종료가
  보장되지는 않는다. v1은 이 advisory 한계를 수용하며, 강제종료 뒤 자식 생존과
  `holder_reaped` 또는 후속 중복 점유가 함께 확인된 incident가 2회 쌓일 때만
  guardian/handshake를 재검토한다. `--use-holder`는 bare acquire/wait로 잡은 홀더의
  pid를 래퍼로 갱신한다 — `acquire --claim-expired true`로 잡은 락 위에서 테스트를
  돌리는 경로가 이것이다. `--use-holder`는 기존 grant를 그대로 승계하므로
  `--mode`/`--for`/`--until`/`--purpose`/`--consume`을 받지 않는다(연장은
  `board extend`). 죽은 pid의 홀더는 sweep이 이미 회수했으므로 그 경우의 재개는
  adoption이 아니라 일반 재획득이다. 대상 홀더가 pid를 이미 기록하고 있으면
  `HOLDER_MISMATCH` + `live_pid_recorded`로 거부된다. 같은 보드에 대한 `with` 중첩
  재진입은 지원하지 않는다.

## 손상 복구

```bash
jhw-control board recover --action reset-state --confirm reset-state --session <session-id>
```

`BOARD_STATE_CORRUPT`일 때만 사용한다. 손상 파일을 타임스탬프 접미로 보존 이동한 뒤
빈 상태를 만든다. 파일 부재는 손상이 아니라 빈 상태다. 정상 상태에서 실행하면
`INVALID_BOARD_INPUT`으로 거부된다.

손상 파일에 배포 복구 guard가 남아 있으면(`recovery_guard_active`), 또는 파일을 해석할 수
없어 guard가 없다는 것을 증명하지 못하면(`recovery_guard_state_unproven`) `reset-state`는
아무것도 바꾸지 않고 `BOARD_RECOVERY_REQUIRED`로 멈춘다. 이때는 status·recovery-inspect·
recovery `with`·recovery-clear도 같은 손상 파일을 읽지 못하므로, 도구로 풀 수 있는 경로가
없다. 운영자가 다음 순서로 직접 복구한다.

1. 이 host에서 board 명령을 쓰는 세션과 배포를 모두 멈춘다.
2. guard가 걸렸을 수 있는 board를 정한다. 손상 파일에서 `recovery_guard`가 있는 board를
   읽을 수 있으면 그 board들이다. 읽을 수 없으면 이 host에 등록했던 board 전부에서,
   `recovery-arm`을 쓰는 고정 패키지 배포를 한 번도 하지 않았다고 확인한 board만 뺀다.
   그런 board에는 guard가 걸릴 수 없다. 확인할 수 없는 board는 대상으로 둔다. 대상이
   없으면 3단계를 건너뛴다.
3. 대상 board마다 host-side 고정 verifier로 패키지 상태를 확인한다. 반쯤 바뀐 board는
   복원한 뒤 다시 확인한다. verifier로 확인할 수 없는 대상이 남으면 4단계로 가지 않는다.
4. 모든 대상이 확인된 뒤에만 board state 파일(`boards.yaml`)을 직접 타임스탬프 접미로 옮겨
   보존하고, board를 다시 등록한다. 파일을 지우지 않는다.

## 설치본 식별

공유 보드의 파일이나 모듈을 교체하기 전에 점유 상태와 현재 설치본을 각각 확인한다. 설치 파일의 해시를 후보 패키지 안의 파일과 대조하고, 로드된 모듈은 실행 중인 빌드 식별자를 패키지 속 모듈과 대조한다. 일치한 패키지와 원복 대상을 기록한다. 같은 버전 문자열에 서로 다른 빌드가 있거나 원복 대상을 식별할 수 없으면 쓰기 전에 멈춘다.

## 배포 복구 guard

```bash
jhw-control board recovery-arm <board-id> --holder <hld-id> --session <session-id> \
  --transaction <uuid> --manifest-sha256 <sha256> --proof-file <absolute-private-path>
jhw-control board recovery-inspect <board-id>
jhw-control board recovery-clear <board-id> --holder <hld-id> --session <session-id> \
  --recovery-proof-file <absolute-private-path>
"$HOME/.local/bin/jhw-control-host" board with <board-id> --mode exclusive \
  (--for <d> | --until <t>) --session <session-id> --purpose <text> \
  --recovery-proof-file <absolute-private-path> -- <recovery-command...>
```

고정 패키지 배포의 첫 원격 쓰기 전에 live pid가 정확히 검증된 exclusive holder로
guard를 arm한다. proof file은 새 0600 owner-only regular file로 먼저 fsync되고 raw
token은 status·stdout·journal에 나오지 않는다. proof는 guard를 정상 경로로 풀 유일한
수단이므로 재부팅·로그아웃 뒤에도 남는 owner-only(0700) 디렉터리에 둔다. control state
디렉터리 아래 private 하위 디렉터리도 쓸 수 있다. `/tmp`나 `$XDG_RUNTIME_DIR` 같은
tmpfs에는 두지 않는다. guard는 원래 holder의 release·만료·
pid 사망과 독립적으로 남는다. 이 상태에서는 일반 acquire/wait/with/share/adopt,
board identity update, unregister가 `BOARD_RECOVERY_REQUIRED` +
`recovery_guard_active`로 멈춘다. matching proof를 제공한 exclusive recovery `with`만
기존 holder·예약 충돌 규칙을 그대로 통과해야 진입한다.

`recovery-clear`는 proof의 board/transaction/manifest/generation/token과 현재 live
exclusive holder/session을 모두 다시 확인한다. host-side 고정 verifier가 복원 파일과
패키지 상태를 독립적으로 검증한 뒤에만 호출하며, 자식 프로그램의 verdict JSON이나
boolean은 clear 권위가 아니다. `recovery_proof_mismatch`,
`recovery_requires_exclusive`, `recovery_holder_session_mismatch`,
`recovery_holder_not_exclusive`, `recovery_holder_untracked`,
`recovery_holder_not_live` 중 하나면 guard를 보존한 채 멈춘다. guard가 있는 정상 state는
`reset-state`나 unregister로 지우지 않는다. 손상 state를 파싱해 모든 board entry에서
guard 부재를 증명할 수 없으면 `recovery_guard_state_unproven`으로 reset을 거부한다.

proof를 잃으면 그 guard는 도구로 풀 수 없다. clear가 proof의 token을 요구하기 때문이다.
이때 운영자가 다음 순서로 직접 푼다.

1. 이 host에서 board 명령을 쓰는 세션과 배포를 모두 멈춘다.
2. 그 board를 host-side 고정 verifier로 확인한다. 반쯤 바뀌었으면 복원한 뒤 다시 확인한다.
3. board state 파일(`boards.yaml`)을 타임스탬프 접미 사본으로 먼저 보존한다.
4. 같은 디렉터리의 임시 파일에 그 board의 `recovery_guard` 필드만 뺀 내용을 쓰고, rename으로
   원본을 바꾼다. 다른 board의 등록·holder·예약은 그대로 두고, 파일은 owner-only 0600의
   단일 링크 일반 파일로 둔다.
5. `jhw-control board list`로 그 board의 `recovery_guard_armed`가 `false`인지 확인한다.

guard 필드를 모르는 이전 runtime은 guard가 있는 state를 strict schema 오류
(`BOARD_STATE_CORRUPT`)로 읽어 일반 명령을 멈춘다. 그러나 그 runtime의 `reset-state`는
guard를 알지 못하므로 guard와 모든 board 등록을 함께 지운다. 이 상태로 rollback하면 guard가
막아야 할 일반 진입이 다시 열린다. 그래서 다음을 지킨다.

- rollback release를 활성화하기 전에 `jhw-control board list`를 실행해 모든 board의
  `recovery_guard_armed`가 `false`인지 확인한다. 하나라도 `true`면 rollback하지 않고,
  guard를 아는 release에서 복구와 `recovery-clear`를 먼저 끝낸다.
- 이전 runtime에서 `BOARD_STATE_CORRUPT`를 만나면 `reset-state`를 실행하지 않는다.
  guard를 아는 release로 되돌아가 위 손상 복구 절차를 따른다.

## 결과 해석

- 점유·예약·좌표 충돌 계열(`BOARD_BUSY`·`BOARD_RESERVED`·`RESERVATION_CONFLICT`·
  `HOLDER_MISMATCH`·`BOARD_LIMIT_EXCEEDED` 등)은 exit `4`이며 bounded 충돌
  좌표(`conflicting_board`)를 동봉한다 — 가득 찬 보드는 일시적 거부이지 크래시가
  아니다. 입력(`INVALID_BOARD_INPUT`)·손상(`BOARD_STATE_CORRUPT`) 계열은 exit `1`.
- exit `75` + reason `board_state_lock`: boards.lock 경합(5초 blocking 대기 초과).
  registry.lock 경합과 reason 축으로 구분된다. 잠시 후 재실행한다.
- board 커맨드는 pilot journal에 기록되지 않는다. 측정 스트림은
  `board-journal.jsonl`(event-typed: command / holder_reaped /
  holder_evicted_expired / reservation_lapsed / state_reset)이다.
- 서브커맨드 `--help`는 미지원 — `INVALID_CLI_ARGUMENT`로 응답한다(2026-08-22
  실측). 커맨드 규격의 정본은 이 문서와 설계 스펙이다.
