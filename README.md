# jhw-notion

Notion AI Workspace를 여러 AI TUI에서 사용할 수 있는 MCP 서버.

## 지원 TUI

- Claude Code
- Gemini CLI
- Codex CLI
- OpenCode / Crush

## 설치

`/jhw:task`가 사용하는 secure launcher는 `claude-config`가 소유한다. 먼저 해당 저장소의
`install.sh`를 실행해 `$HOME/.local/bin/jhw-control-host`를 설치해야 한다. 이 저장소의
설치기는 launcher의 공개 host contract가 지원되는 v5, v6 또는 v7이고
`secure-store-only`인지 확인한다. v5는 `unlock`,
`preflight`, `portfolio status`, `task start`, `task child-start`, `task contract`,
`task completion-ready`, `task promote`, `task status`, `task handoff`, `task finish`,
`task recover`, `task assert-owner`, `board status`, `board acquire`, `board with`를 정확히
포함한다. v6는 v5 배열 끝에 `repository register`를, v7은 v6 배열 끝에
`project register`를 추가한다. 명령이나 순서가 해당 버전과 다르면 global wiring을
활성화하기 전에 중단한다. 공개 deployment CLI는
Linux `/proc`, Bash, 실행 가능한 `/usr/bin/flock`,
Node.js 22 이상이 필요하다. Node가 없거나 22보다 오래되면 다른 module을 읽기 전에
`DEPLOY_NODE_UNSUPPORTED`로 끝난다.

v2 최초 설치·bootstrap 이행·legacy rollback에는 `/usr/bin/python3`의 표준 `ctypes`와
Linux/libc의 `renameat2(RENAME_NOREPLACE, RENAME_EXCHANGE)` 지원도 필요하다.
유지보수 명령은 live bootstrap/current를 바꾸기 전에 같은 파일시스템에서 두 연산을 확인한다.
지원하지 않으면 일반 rename으로 우회하지 않는다. 실행 가능한 Python을 임의 선택하거나
pip/npm 패키지를 추가하지 않으며, 일반 MCP·hook 호출에는 이 보조 경로를 사용하지 않는다.
검사는 `.jhw-runtime/.jhw-atomic-probe.v1`에 생성한 두 디렉터리를 재사용한다.
검사 공간에 잠금을 잡고 소유 증거와 실제 객체가 일치하는지 검증한다. 검사 중단 후에도
초기 생성 기록이나 같은 두 객체가 확인되면 재시도할 수 있다. `probe_state` 오류가 나면 남은 증거를 보존하고
조사한다. 이전 버전이 남긴 `.jhw-atomic-source-*`, `.jhw-atomic-destination-*`도 보존한다.

```bash
git clone https://github.com/jhw7500/jhw-notion.git
cd jhw-notion
./install.sh --help
```

운영 설치와 업데이트는 준비와 활성화를 분리한다. `--prepare`는 active consumer가 있어도
실행할 수 있으며 checkout의 live `dist`나 `node_modules`, `current`, HOME 설정을 바꾸지
않는다. 출력 JSON의 `releaseId` 전체를 그대로 보관하고 별도 maintenance window에서만
그 정확한 ID를 활성화한다.

`--prepare`는 릴리스의 `skills/`와 그 아래 디렉터리에서 쓰기 권한을 제거한 뒤 권한을 매니페스트에 기록한다.
이 권한은 설치된 스킬 링크에서 실행된 비루트 OMX 훅이 작업 상태를 자동 생성하는 것을 막는다.
릴리스 소유자는 쓰기 권한을 다시 부여하거나 상위 경로에서 디렉터리를 교체할 수 있다.
OMX 세션은 작업할 프로젝트 디렉터리에서 시작하고, 스킬 문서는 설치 링크로 읽는다.
기존 릴리스에 이 보호를 적용하려면 새 후보를 준비하고 활성화한다. 기존 디렉터리를 직접 `chmod`하면 매니페스트 검증이 실패한다.

실제 훅 회귀 시험은 oh-my-codex가 npm 전역에 설치된 환경에서 비루트 계정으로 실행한다.
임시 HOME의 설치 링크와 별도의 프로젝트 디렉터리에서 같은 훅을 실행하고 릴리스 매니페스트를 다시 검사한다.

```bash
RUN_OMX_HOOK_TEST=1 node --test --test-name-pattern='installed OMX hooks' scripts/test-runtime-store.mjs
```

빌드하지 않은 detached checkout에서 host contract 배선만 재현하려면 명시적인 오프라인 fixture를 사용한다.
이 모드는 최소 `dist` entry와 Guard 진단 fixture를 격리된 임시 저장소에 생성하므로 host contract 승인·거부와 global wiring
경계만 검사한다. 실제 runtime build, 공개 `install.sh` entrypoint 또는 live deployment 검증을 대신하지 않는다.

```bash
JHW_INSTALL_TEST_ONLY=host-v6-offline bash scripts/test-install-safety.sh
JHW_INSTALL_TEST_ONLY=host-invalid-offline bash scripts/test-install-safety.sh
node --test --test-name-pattern='fresh default accepts the exact v6|invalid v6 host contract' scripts/test-runtime-deploy.mjs
```

마지막 명령은 격리된 build fixture로 persistent activation pointer 생성과 invalid v6의 활성화 상태 미생성을 검사한다.
`-offline` 접미사가 없는 기존 `host-*` 및 전체 install-safety 실행은 실제 `mcp-server/dist`와
`mcp-server/node_modules`를 계속 사용한다.

공개 `install.sh`의 실제 build와 persistent activation을 smoke test하려면 disposable Linux container에
현재 checkout을 `/source`로 read-only mount한다. 컨테이너에는 Node.js 22 이상, npm, Git, Bash,
`/usr/bin/flock`이 있어야 하며 non-root 사용자, 모든 capability 제거, `no-new-privileges`로 실행한다.
Docker/Podman socket과 credential은 mount하거나 전달하지 않는다. npm registry 접근이 필요한 새 컨테이너라면
그 접근만 허용한다. 다음 스크립트를 컨테이너 내부에서 실행한다.

```bash
set -eu
umask 022
test "$(id -u)" -ne 0
command -v node npm git bash /usr/bin/flock >/dev/null
test "$(node -p 'Number(process.versions.node.split(`.`)[0])')" -ge 22

mkdir -m 700 /tmp/jhw-notion-public-smoke
cd /tmp/jhw-notion-public-smoke
export HOME="$PWD/home"
mkdir -p -m 700 "$HOME/.local/bin" "$HOME/.codex"
git clone -q --no-local /source repo
cd repo

cat >"$HOME/contract.json" <<'JSON'
{"commands":["unlock","preflight","portfolio status","task start","task child-start","task contract","task completion-ready","task promote","task status","task handoff","task finish","task recover","task assert-owner","board status","board acquire","board with","repository register"],"credential_policy":"secure-store-only","name":"jhw-control-host","version":6}
JSON
cat >"$HOME/.local/bin/jhw-control-host" <<'SH'
#!/bin/sh
[ "$#" -eq 1 ] && [ "$1" = --contract ] || exit 64
exec cat "$HOME/contract.json"
SH
chmod 700 "$HOME/.local/bin/jhw-control-host"

bash ./install.sh >"$HOME/activate.json"
bash ./install.sh --status >"$HOME/status.json"
node -e 'const fs=require("node:fs"),p=process.env.HOME; const a=JSON.parse(fs.readFileSync(`${p}/activate.json`)),s=JSON.parse(fs.readFileSync(`${p}/status.json`)); if(a.code!=="DEPLOY_ACTIVATED"||!a.releaseId||s.code!=="DEPLOY_STATUS"||s.releaseId!==a.releaseId||s.recoveryPending!==0) process.exit(1); console.log(a.code,s.code,s.releaseId,s.recoveryPending)'
```

이 smoke test는 disposable HOME에서 공개 entrypoint, 실제 `npm ci`/build, 첫 activation과 status의
영속 release 일치를 검증한다. 기존 설치의 update/rollback, 실제 Project Control credential 및 live host 배포는 범위 밖이다.


```bash
./install.sh --prepare
./install.sh --status
./install.sh --activate 'r-<40-or-64 lowercase hex source revision>-<64 lowercase hex content digest>'
```

release ID는 `--prepare`가 반환한 `r-` 접두사의 lowercase hex 문자열만 허용한다. 생략,
축약, path, 임의 별칭은 허용하지 않는다. 아무 인자 없는 `./install.sh`는 설치 흔적이 전혀
없는 fresh host에서만 같은 staged build와 gated activation을 연속 수행한다. runtime store,
control/hook link 또는 지원 TUI 설정 파일이 하나라도 있으면 build·배선 없이
`DEPLOY_EXPLICIT_ACTIVATION_REQUIRED`와 `--prepare`, `--activate RELEASE_ID`를 반환한다.

| 명령 | 공개 동작 |
|---|---|
| `./install.sh --prepare` | private stage에서 `npm ci`와 build를 수행하고 immutable release를 검증·보존한다. 의존성 패키지는 build에만 쓰고 release에는 빈 `mcp-server/node_modules`만 남긴다. live pointer와 HOME은 그대로다. source 입력(`skills`, `mcp-server/src`, `mcp-server/scripts` 등) 아래에 git이 무시하는 파일이 있으면 `DEPLOY_SOURCE_INVALID` / `ignored_source_files`로 거부한다. 검사는 복사·build 전에 하고 build 뒤에 다시 한다(`.git`·`.ai`·`.superpowers`·`node_modules`·`dist` 아래는 release에서 빠지므로 대상이 아니다). 추적되지 않았지만 무시되지 않은 파일은 release에 복사되고 `dirty: true`로 보고된다. git은 빈 무시 디렉터리를 나열하지 않으므로, 비어 있거나 내용이 모두 제외 이름(`node_modules` 등) 아래에 있는 무시 디렉터리는 거부되지 않고 `dirty`에도 반영되지 않은 채 빈 디렉터리로 release에 복사된다. 인자 없는 첫 설치도 같은 staged build를 거치므로 같은 검사를 받는다. |
| `./install.sh --status` | 선택된 release, predecessor 유무, pending recovery 수와 `tui`·`app_server`·`legacy`·`managed` 집계만 반환하는 advisory 조회다. |
| `./install.sh --status RELEASE_ID` | 기존 v2 설치에서 보존된 후보의 지문, 정지 전환의 정적 조건, 현재·후보 MCP 번들의 계약을 확인한 뒤 `candidate.activationMode`와 `candidate.mcpContractVerified: true`를 반환한다. |
| `./install.sh --activate-compatible RELEASE_ID` | v2에서는 release와 bootstrap 세대의 검증된 pair를 게시한다. 기존 bound root와 실행 중인 일반 호출은 원래 pair를 유지하며, 신규 root와 다음 호출이 새 pair를 선택한다. 후보 검증 뒤 publication exclusive 구간에서는 봉인한 root/process 증거와 pointer만 다시 확인한다. |
| `./install.sh --activate RELEASE_ID` | consumer가 없음을 확인하고 exclusive admission을 유지한 채 지정한 retained release를 활성화한다. |
| `./install.sh --activate RELEASE_ID --guard-observe` | 기존 managed v1 설치를 명시적 host 관찰 모드로 전환한다. 현재 배선을 먼저 검증하고 Claude·Codex 네 이벤트를 배선한 뒤 private policy를 마지막에 게시한다. 첫 설치와 `--adopt-from` 조합은 거부한다. 이미 관찰 모드면 일반 activate와 같다. |
| `./install.sh --activate RELEASE_ID --adopt-from LEGACY_CHECKOUT` | 첫 managed activation 전용. 같은 저장소의 다른 checkout(정규 절대경로, 같은 git common dir)이 남긴 legacy 설치를 넘겨받는다. 그 checkout을 정확히 가리키는 legacy 링크와 `node <LEGACY_CHECKOUT>/mcp-server/dist/index.js` MCP 항목만 adopt하며 env 키는 보존하고, 이 release에 없는 이름의 legacy Codex 링크는 제거한다(실패 시 preimage로 복원). 두 checkout 모두 consumer가 없어야 한다. 보존된 기본값 외 env는 이후 `--uninstall`에서 항목과 함께 사라지므로 재설치 뒤 다시 입력해야 한다. |
| `./install.sh --rollback` | v2의 검증된 predecessor pair를 게시한다. 호환되는 live bound root는 계속 원래 pair를 사용한다. 비호환 predecessor로 돌아가거나 최초 v1→v2 이행을 되돌릴 때는 소비자를 정지한다. 최초 이행의 rollback은 migration anchor의 v1 current와 원래 bootstrap을 함께 복원한다. |
| `./install.sh --uninstall` | 확인된 installer-owned HOME wiring만 제거한다. release, activation, `current`, bootstrap, recovery evidence는 보존한다. 결과의 `envDropped`는 제거된 jhw-notion MCP 항목에 사용자 env가 있던 adapter 이름만 나열한다(값·경로 없음). Codex의 기본 `JHW_RUNTIME_SESSION_BINDING` 전달만 제거된 경우는 사용자 env 손실로 보고하지 않는다. 선택된 release의 wiring 라이브러리가 이 구분보다 오래되어 제거 여부를 알 수 없으면 `envDropped`는 `null`이다. |
| `./install.sh --refresh-bootstrap` | v1 managed 설치에서 현재 release가 runtime generation 2를 선언할 때 consumer가 없는 정지 상태로 stable router와 첫 bootstrap 세대를 설치한다. 이미 v2이고 current pair가 정확하면 `unchanged: true`인 검증 no-op이다. |
| `./install.sh --migrate-codex-config` | 기존 managed Codex 항목 하나에 `JHW_RUNTIME_SESSION_BINDING` 전달을 추가한다. 사용자 `env_vars`와 env child table은 보존하며 중복·금지 loader 변수·모호한 TOML은 변경 전에 거부한다. |
| `./install.sh --prune` | 기록 보존·정리 계획만 읽는다. 파일을 만들거나 지우지 않는다. |
| `./install.sh --prune --apply` | deploy·publication·세대 lease와 binding record 아래 계획을 다시 검증한다. 모든 후보의 복구 복사본을 검증·내구화한 뒤 원본을 정리하며 pending·불명 상태가 있으면 전체 삭제를 거부한다. |

설치 흔적이 없는 host의 첫 활성화는 stable bootstrap entry를 설치한다. 첫 release가 runtime
generation 2이면 stable router와 immutable bootstrap 세대 저장소를 바로 만들고, `current`에는
release와 `bootstrapId`를 묶은 pair를 게시한다. 기존 managed v1 설치는 일반 `--activate`로
generation 2 release를 먼저 선택한 뒤 아래의 정지 이행 순서를 완료해야 이 pair를 게시한다.
성공 뒤 MCP/control/hook은
`.jhw-runtime/bootstrap/jhw-runtime-{entry,control,hook}`를 거쳐 admission lease를 잡는다.
유효한 v2 parent binding이 있으면 그 binding의 release·bootstrap pair를 선택하고, 없으면
`.jhw-runtime/current`의 pair를 한 snapshot으로 선택한다. 두 경우 모두 한 호출 안에서
서로 다른 세대의 helper를 섞지 않는다. 스킬은
`.jhw-runtime/current/skills`를 가리킨다. 준비 단계는 세 selector마다 npm 실행 코드를
단일 CJS bundle로 만들며, bootstrap은 manifest로 검증한 bundle inode를 descriptor로 고정해
실행하고 그 뒤 built-in이 아닌 module load를 거부한다. 따라서 검사 뒤 release의 다른 JS나
`node_modules`가 교체되어도 새 바이트를 불러오지 않는다. control authorization에 쓰는 tool
version도 build 시 package metadata에서 읽어 bundle bytes에 삽입하므로 실행 중 mutable
`package.json`을 다시 읽지 않는다. descriptor 실행 전에 bootstrap은 검증한 selected release
root를 변경 불가능한 process-local binding으로 전달하므로 control이 `/proc/self/fd` 위치를
저장소 root로 오인하지 않는다. 일반 설치의 bootstrap MCP는 canonical `mcp-server/.env`를
owner·mode·type·single-link·identity 검사 뒤 열린 descriptor로 상속한다. 인증된 runner가 bounded fatal-UTF-8
parser로 descriptor를 읽고 전후 identity를 대조한 뒤 `NOTION_API_KEY`만 process environment에
반영하고 fd를 닫는다. 다른 well-formed key는 실행하거나 전달하지 않으며 Node startup injection
변수도 selector child environment에서 제거하므로 credential data가 bundle보다 먼저 코드로
평가되지 않는다. hook runner는 모든 이벤트에서
timeout 뒤 `SIGTERM`, 200 ms 뒤 `SIGKILL` 순으로 종료를 보장하고, watchdog timeout은 event 형태의
`GUARD_HOOK_TIMEOUT`(SessionEnd는 `{}`)으로, 그 밖의 runner 실패는 `GUARD_UNAVAILABLE`로 한 줄만 낸다. 설치기는 다음 wiring을
ownership proof와 기존 no-clobber transaction으로 생성한다.

1. `~/.local/bin/jhw-control`과 `~/.local/bin/jhw-control-hook`
2. 설치된 TUI의 skill/command link
3. 각 TUI 설정 파일의 managed bootstrap MCP entry
   - Claude: `~/.claude.json`의 `mcpServers`
   - Gemini: `~/.gemini/settings.json`의 `mcpServers`
   - OpenCode: `~/.config/opencode/opencode.json`의 `mcp`
   - Codex: `~/.codex/config.toml`의 `mcp_servers`
4. Claude Code와 Codex의 repository-owned `UserPromptSubmit`·`PreToolUse`·`PostToolUse`
   Guard command group과 evidence-only `SessionEnd` command group

첫 migration에는 managed predecessor가 없다. mutation을 시작한 activation이 실패하면 release와 private
`.jhw-runtime/.deploy.<32 lowercase hex>/`의 `state.json`, `before.json`, bounded phase log,
기존 hook transaction evidence를 보존하고 maintenance를 계속 유지한 채 operator가
검토한다. `--rollback`은 legacy checkout이나 과거 wiring을 복원하지 않으며 이 경우
`DEPLOY_PREDECESSOR_INVALID`로 거부된다. 자동 복원 command는 없다.

이후 일반 retained release 활성화는 `current` pointer만 바꾸고 TUI 설정을 다시 쓰지 않는다.
일반 activation/rollback은 stable bootstrap(`.jhw-runtime/bootstrap`)도 다시 설치하지 않으며, 이
bootstrap은 처음 helper를 가져온 release(`sourceReleaseId`)를 계속 고정한다. v2의 bootstrap 세대는
이와 별개로 배포하는 release마다 만든다.


### 세션을 유지하는 호환 MCP 업데이트

v2 bootstrap을 설치한 뒤에는 wrapper가 시작한 클라이언트 프로세스와 그 후손을
하나의 release·bootstrap pair에 고정할 수 있다. 예를 들어 관리 checkout에서 다음처럼 시작한다.

~~~bash
node .jhw-runtime/bootstrap/jhw-runtime-entry session -- codex
~~~

wrapper는 pair·프로세스 identity·상속 lease에 연결된 private root binding을 만들고,
MCP/control/네 종류의 hook은 호출마다 그 parent 아래의 invocation binding을 만든다.
이때 FD 3은 admission, FD 6은 invocation, FD 7은 bootstrap 세대, FD 8은 parent root의
수명 증거다. 이후 default가 바뀌어도 같은 wrapper의 새 명령과 MCP 재연결은 원래 pair를 사용한다.
환경에서 binding이 사라지거나 변조되면 원래 세션의 후속 호출을 거부하며 current로
대체하지 않는다. binding은 버전 선택 정보이고 기존 control 승인이나 board lease를
대체하지 않는다.

후보는 평소처럼 준비하고, 아래 별도 명령으로 호환성을 확인한 뒤 default를 바꾼다.

~~~bash
./install.sh --prepare
./install.sh --activate-compatible RELEASE_ID
~~~

release 안의 `mcp-server/src/control/runtime-compatibility.json`은 공유 영속 계약의
`generation`과 공존 가능한 보안 세대 `guardFloor`를 선언한다. 두 값이 같은 release끼리는
기존 MCP tool/entry 영역 외에도 명시적으로 허용한 Guard/control 구현 파일과 일반 스킬
Markdown의 내용 변경을 허용한다. 파일 경로·종류·권한과 모든 symlink 대상은 계속 비교한다.
새 파일·디렉터리의 추가·삭제와 allowlist에 없는 구현 파일 변경은 호환 전환으로 처리하지 않는다.

| 비교 대상 | 호환 전환 조건 |
|---|---|
| `generation`, `guardFloor` | 두 release의 값이 각각 같음 |
| 허용된 Guard/control 구현과 기존 테스트·fixture 파일 | regular file의 내용만 달라도 됨; 경로·종류·권한은 같음 |
| 일반 스킬 Markdown | 실행 권한이 없는 regular file의 내용만 달라도 됨 |
| `config`, `private-control-config`, `guard-policy`, `session-end-config`, `schemas`와 대응 컴파일 산출물 | 내용까지 같음; MCP의 public config도 포함 |
| 스킬의 `scripts` 아래 파일과 모든 symlink | 실행 스크립트 내용과 링크 대상까지 같음 |
| v2 세대 helper(`runtime-entry.mjs`, `runtime-safety.mjs`, `runtime-store.mjs`) | generation 2끼리는 내용만 달라도 됨. 세 파일의 경로·종류·권한은 같아야 하며 후보 bytes는 별도 `bootstrapId` 세대로 봉인됨 |
| stable router(`jhw-runtime-entry`, `jhw-runtime-control`, `jhw-runtime-hook`) | 집합·내용·권한까지 같음. router contract 변경은 live 호환 전환 대상이 아님 |
| 설치기 구현(`runtime-deploy.mjs`) | generation 2끼리는 내용만 달라도 됨. 배포를 실행하는 checkout에서만 동작하고 보존된 release의 호출은 이 파일을 쓰지 않는다. 저장되는 지문에는 계속 포함한다. 전담 서비스 UID로 쓰는 관리형 모드는 저장된 지문을 비교하므로 내용까지 같아야 함 |
| 공용 wiring, package/lockfile, 실제 dependency bytes, 그 밖의 공용 파일 | 집합·내용·권한까지 같음 |

공유 기록을 직접 쓰는 store와 Registry/worktree/authority/journal/handoff/portfolio 계약 모듈은
구현 allowlist에 자동 포함하지 않는다. 이들 파일의 변경도 계속 내용 전체로 비교한다.
`generation`은 공유 레코드의 필드뿐 아니라 저장 경로·lock 이름·digest 해석도 포함한다.
그 계약을 바꿀 때는 세대를 올리고 저장소의 해당 세대 golden 계약 시험을 갱신한다.
`guardFloor`는 보안 수정 때문에 이전 구현과 공존을 허용할 수 없을 때 올린다.
이는 호스트에 저장되는 단조 증가 최소 버전이나 일반 rollback 금지를 뜻하지 않는다.
두 값 또는 보호된 파일이 다르면 `DEPLOY_COMPATIBILITY_MISMATCH`로 거부하며, 기존
default와 세션 binding은 유지한다. 비호환 변경은 그 변경에 별도로 지원되는 정지 이행
경로가 있을 때만 해당 절차를 따르며, 지원 경로가 없으면 활성화하지 않는다.

### 기존 v2 설치에서 정지 배포하기

빌드 서버에서는 저장소의 `scripts/jhw-deploy.sh`를 `install -m 700 scripts/jhw-deploy.sh ~/jhw-deploy.sh`로 설치한다. 평소 배포는 작업 세션을 열어 둔 채 **별도 일반 SSH 터미널**에서 다음 명령 하나로 시작한다.

```bash
~/jhw-deploy.sh --to origin/main
```

스크립트는 목표 커밋이 이미 live이면 종료한다. 그 외에는 checkout 이동과 후보 준비를 확인받고, 전체 release ID로 후보 상태를 조회한다. 후보가 하나면 ID를 자동 선택하고, 여러 개면 세션 종료 전에 목록을 표시한다. `compatible`이면 기존 세션과 서비스를 유지한 채 활성화 승인을 받는다. `stopped`일 때만 종료 대상과 y/n을 표시하고, 소비자와 복구 상태를 확인한 뒤 활성화·bootstrap 갱신을 진행한다. 이미 준비한 특정 후보는 `~/jhw-deploy.sh --release <전체-ID>`로 지정한다. 마지막 로그에서 활성 release, 링크, 중지한 서비스의 복원 결과를 확인한다. 스크립트는 세션 종료를 묻기 전에 두 MCP 번들의 초기화 결과와 기존 도구 계약을 비교한다. 계약이 다르거나 설치기가 비교 결과를 제공하지 않으면 이 단계에서 멈춘다. 활성화할 때도 현재 상태를 기준으로 다시 검증한다. 판별하지 못한 프로세스 때문에 4단계나 활성화가 거부되면 같은 점검을 다섯 번 더 해, 계속 남아 있는 프로세스는 PID·이유·프로그램 이름·부모 PID·실행 시간을, 잠깐 나타난 프로세스는 수만 보여 준다. 명령줄은 비밀 값이 있을 수 있어 출력하지 않고 직접 보는 명령을 안내한다.

host wiring 전환은 두 가지를 지원한다. 하나는 `54b2253`의 host v5 wiring에서 `68cd81d`의 v5·v6
wiring으로, 다른 하나는 `68cd81d`에서 v7도 지원하는 현재 wiring으로 옮긴다. 두 번째 전환은 같은 SSH
명령 `~/jhw-deploy.sh --to origin/main`을 쓰며, 전환 중에는 현행 v6 host 계약을 유지하고 jhw-notion
설치기를 먼저 활성화한다. `54b2253`에서 현재 `main`으로 바로 가는 전환은 지원하지 않는다. 세션 종료를
묻기 전에 `stopped_migration_required`로 거부하며 live와 세션은 그대로다. 이때는 최신 `main`의
스크립트를 설치한 뒤 `68cd81d`를 거쳐 두 번에 나눠 옮긴다. 첫 명령이 `=== 배포 완료`로 끝난 것을
확인하고 다음 명령을 실행한다.

```bash
~/jhw-deploy.sh --to 68cd81d57c8924cc7dd7f01468e8b066003c0c29
~/jhw-deploy.sh --to origin/main
```

`68cd81d`의 설치기는 게시 구간이 1초를 넘으면 `DEPLOY_SOURCE_CHANGED`로 거부한다. live는 그대로이므로
서버가 한가할 때 첫 명령을 다시 실행한다.

세션 종료를 묻기 전에 후보의 `./install.sh --status`가 두 wiring 파일의 exact 해시 쌍, 나머지 고정
계약, host 계약, 기존 연결과 되돌아갈 이전 release의 무결성을 확인한다. 설치된 `~/jhw-deploy.sh`가
이전 release의 복사본이어도 checkout 이동 뒤에는 후보의 status 구현을 호출한다. 판정이 실패하면 live와
세션을 유지하고 표시된 오류를 확인한다. 지원되는 전환에서는 y/n 승인 뒤 기존 HOME 설정을 유지한 채
release 포인터를 전환한다.

설정 보존은 세션을 모두 끈 활성화 직전과 활성화 뒤의 설정 파일·제어 훅을 비교해 확인한다. 세션이
종료되면서 바뀐 파일은 이름만 참고로 표시하고 비교에서 제외한다. 설정 값은 출력하지 않는다. 배포 완료와
서비스 복원이 확인되면 세션을 재개한다. 다음 경우에는 `=== 상태 확인 필요`로 끝나며, 세션과 멈춘 서비스를
그대로 두고 확인한다.

- 활성화 전에 제어 훅 링크가 바뀌었거나 항목을 읽을 수 없는 경우: 활성화하지 않았으므로 live는 이전 release다.
  표시된 항목을 바로잡고 배포 명령을 다시 실행한다. 다시 실행한 명령은 앞선 실행이 멈춘 서비스를 켜지 않는다.
  배포가 끝나면 첫 실행의 로그에 적힌 시작 명령으로 그 서비스를 켠 뒤 세션을 재개한다.
- 활성화 중 달라진 항목이 있는 경우: `./install.sh --status`의 `releaseId`가 후보와 같고 `recoveryPending`이
  0이며, 표시된 파일의 jhw-notion 항목과 제어 훅 링크가 맞으면 재개해도 된다. 배포 명령을 다시 실행해도 설정을
  비교하거나 서비스를 켜지 않으므로, 로그에 적힌 시작 명령으로 멈춘 서비스를 켠 뒤 세션을 재개한다.
- 복구 대기가 남은 경우: 로그와 `./install.sh --status` 결과에 따라 먼저 복구한다.


정지 배포의 종료 목록에는 설치기가 현재 소비자로 확인한 프로세스와 검증된 활성 lease를 실제로 열고 있는 프로세스가 들어간다. 세션 기록의 owner만 일치하면 참고용으로 표시한다. TERM과 KILL은 각각 승인할 때 PID와 종류를 표시한다. 스크립트는 표시 전에 Linux pidfd를 확보하고 승인 직후 소비자 목록을 다시 확인한다. 대상이 바뀌면 목록을 다시 조회하며, pidfd를 사용할 수 없으면 신호를 보내기 전에 중단한다.

종료를 승인받기 전에 `jhw-control board`로 잡혀 있는 보드의 이름, 목적, 예약이 끝나는 시각도 보여 준다. 예약을 잡은 프로세스가 종료 목록에 있으면 그 PID와 함께 시험이 끊긴다고 알리고, 그 프로세스가 이미 끝났으면 예약 기록만 남았다고 알린다. 예약은 보드 명령과 같은 상태 폴더(`control.env`의 `JHW_CONTROL_STATE_DIR`)에서 읽는다. 자동으로 막지는 않으므로 시험을 끝까지 돌려야 하면 승인하지 말고 끝난 뒤 다시 실행한다. 보드 예약 없이 도는 시험은 나오지 않는다.

기존 릴리스가 보관된 관리 checkout에서 실행한다. 설치기의 `./install.sh --help` 출력에 `--status RELEASE_ID`가 있어야 한다.

1. `./install.sh --prepare`의 `releaseId` 전체를 기록한다. 이미 준비한 후보를 배포할 때는 그 ID를 그대로 사용한다.
2. 세션 종료 전에 `./install.sh --status RELEASE_ID`를 실행하고 현재 `releaseId`도 기록한다. `candidate.activationMode`가 `compatible`이면 `--activate-compatible RELEASE_ID`를 사용할 수 있다. `stopped`이면 아래 정지 절차를 따른다. 이 조회는 설치된 stable router, Codex 링크 구성, wiring 스크립트 및 영속 계약 선언을 확인한다. 두 MCP 번들이 보고한 프로토콜 버전, capabilities, 기존 도구별 계약을 비교해 성공한 경우에만 `candidate.mcpContractVerified: true`를 반환한다. 기존 도구의 입력 스키마가 달라지면 정지 배포도 거부된다. 기존 계약을 보존하고 새 도구를 추가하는 변경은 이 비교를 통과할 수 있다.
3. 유지보수 시간에 소비자 세션을 종료하고 `./install.sh --status`에서 `inventory.clear: true`, `inventory.uncertain: 0`, `recoveryPending: 0`을 확인한다.
4. `./install.sh --activate RELEASE_ID`에 1단계의 전체 ID를 전달한다. 설치기는 exclusive admission을 유지하고 게시 직전에 소비자를 다시 확인한다. `DEPLOY_ACTIVATED` 뒤 `./install.sh --status`의 `releaseId`가 후보와 같고 `predecessorAvailable: true`, `recoveryPending: 0`인지 확인한다.
5. 이전 버전으로 복원하려면 같은 정지 상태에서 `./install.sh --rollback`을 실행한다. `DEPLOY_ROLLED_BACK` 뒤 `--status`의 `releaseId`가 2단계에서 기록한 ID와 같고 `recoveryPending: 0`인지 확인한 뒤 세션을 재개한다.

정지 활성화 도중 중단됐으면 세션을 정지한 상태에서 같은 후보 ID로 `--activate`를 다시 실행한다. 설치기가 해당 v2 게시 기록과 포인터의 일치를 확인해 복구한다. 다른 후보의 기록이나 검증할 수 없는 기록으로 `DEPLOY_RECOVERY_REQUIRED`가 나오면 유지보수 상태와 기록을 보존한다. 같은 release가 이미 선택됐으면 기존 predecessor를 유지한다.

v2 release 사이의 `--rollback`이 도중에 중단됐으면 먼저 `./install.sh --status`의 `releaseId`를 확인한다. 되돌리려던 release가 이미 선택됐으면 롤백은 게시된 상태이므로 `--rollback`을 다시 실행하지 않는다. 다시 실행하면 남은 기록을 정리한 뒤 한 단계 더 되돌린다. 남은 기록은 다음 `--activate-compatible`이 정리하며, `--activate`는 `pair_journal_target_mismatch`로 거부한다. 최초 v2 이행을 v1로 되돌리던 `--rollback`이 중단된 경우는 다르다. 정지 상태에서 `--rollback`을 다시 실행해야 복구가 끝나며, 한 단계 더 되돌리지 않는다.

### 세대와 MCP 계약 검증

선언이 없거나 generation 1인 release는 기존 지문 계산을 유지하며 generation 2 release와
공존 전환하지 않는다. 이미 managed v1 설치가 generation 2 release를 처음 선택하는 경우에는
consumer를 정지한 뒤 일반 `--activate`, `--migrate-codex-config`, `--refresh-bootstrap`
순서로 이행한다. 설치 흔적이 없는 host에 generation 2 release를 처음 활성화하는 경로는 첫
v2 pair와 router를 직접 게시하므로 이 v1 이행 순서를 적용하지 않는다.

current와 후보의 MCP를 각각 초기화하고
tools/list를 확인해 protocol·capabilities 및 기존 tool의 input/output schema·
execution·_meta와 기타 동작 필드가 같은지도 검사한다. title·description·icons는 표시
metadata이고 annotations는 호출 방법과 결과를 바꾸지 않는 안내이므로 계약 비교에서
제외한다. MCP 형식 검증을 통과한 새 tool 추가는 허용한다.
구현의 의미적 호환성까지 이 검사로 증명하지는 않으므로 후보 자체의 제품 시험은 계속 필요하다.

공존 전환은 candidate 검증과 MCP 계약 비교를 publication lock 밖에서 마친다. 그 뒤 짧은
publication exclusive 구간에서 봉인한 root/process membership과 destination evidence를
재검증하고 pair pointer만 게시한다. 이 구간이 1초를 넘으면 pointer를 바꾸지 않고
`DEPLOY_SOURCE_CHANGED` / `publication_time_limit`로 거부한다. 새 호출은 이 구간을 2초까지 기다린다. 이 대기는 호출이 고른 release의 helper에 들어 있으므로, 0.5초까지만 기다리던 release가 current인 배포에서는 일부 호출이 `DEPLOY_MAINTENANCE`나 `DEPLOY_SESSION_INVALID`로 거부될 수 있고 다시 실행하면 된다. admission lock을 단독으로 쥔 정지 전환과 세션 없는 rollback은
새 세션이 이미 시작되지 못하므로 5초까지 허용한다. bound 호출은 current와 publication lock을 읽지 않고
parent pair와 bootstrap 세대 lease를 사용하므로 기존 root는 전환 중·후에도 원래 pair를 유지한다.
`--rollback`도 v2 pair 사이에서는 같은 publication 경로를 사용한다. 위 호환 조건이
다르거나 MCP 계약이 달라지는 rollback은 consumer가 없는 정지 상태에서만 허용한다.

#### 일반 세션을 연 채 배포하기

일반 세션은 wrapper 없이 실행한 평소의 `claude`·`codex`다. hook, control, MCP 서버는 시작할 때마다
그 시점의 current pair를 고르고 자기 호출 기록과 lease를 남긴다. 그래서 `--activate-compatible`과
호환 `--rollback`은 일반 세션을 끄지 않고 진행한다.

| 열린 세션에서 쓰는 것 | 새 release가 적용되는 시점 |
|---|---|
| hook, control 명령 | 다음 호출부터 |
| MCP 도구 | 새 세션부터. Claude Code에서는 `/mcp`에서 다시 연결한 뒤부터 |

판정은 호출 기록으로 한다.

- 실행 중인 일반 호출의 release가 후보와 호환되지 않으면 `DEPLOY_CONSUMERS_ACTIVE` / `unbound_incompatible`로
  거부한다. 비호환 전환은 정지 상태에서만 하므로 보통은 생기지 않는 상태를 막는 검사다. 그 호출을 띄운
  세션을 닫거나 정지 배포를 쓴다.
- 후보가 current와 호환되지 않거나 기존 MCP 도구 계약을 바꾸면 거부하고 default를 유지한다.
- 프로세스 목록은 기록을 남기지 않는 서버를 찾는 데만 쓴다. bootstrap을 거치지 않고 이 checkout이나
  release에서 직접 실행한 서버가 있으면 `DEPLOY_CONSUMERS_ACTIVE` / `direct_server`로 거부한다. 다른 checkout의
  서버와 hook은 세지 않는다. 판별할 수 없는 프로세스는 명령줄이 이 저장소의 런타임 파일을 가리킬 때만
  `DEPLOY_INVENTORY_UNCERTAIN`으로 거부한다. 작업 폴더가 지워졌거나 읽을 수 없으면 상대 경로가 어디를 가리키는지
  알 수 없으므로 런타임 파일과 이름만 같아도 거부한다. 명령줄도 읽을 수 없는 프로세스는 확인하지 못한다.

등록하거나 지우다가 끊긴 호출 기록(`manifest.json`이 없는 `.creating.*`·`.retired.*`)이 있으면 설치기는
`DEPLOY_SESSION_INVALID`로 거부한다. `~/jhw-deploy.sh`는 활성화를 묻기 전에 같은 검사를 하고, 그런 기록이 있으면
목록을 보여 준 뒤 y/n 승인을 받아 `~/jhw-deploy-quarantine/`으로 옮기고 계속한다. 세션은 연 채로 두면 된다.
기록은 지우지 않으며 되돌리는 명령을 로그에 남긴다. 생긴 지 10분이 지나지 않았거나 사용 중인 프로세스가 있는 기록은
옮기지 않는다. 그런 기록이 하나라도 있으면 이유를 표시하고 live를 유지한 채 끝나므로, 이유가 풀린 뒤 배포 명령을
다시 실행한다.

정지 배포, `--prune`, 전담 서비스 UID로 쓰는 관리형 모드는 기존처럼 살아 있는 일반 호출이 있으면 거부한다.
관리형 모드에서는 설치기 구현만 다른 후보도 `DEPLOY_COMPATIBILITY_MISMATCH`로 거부한다. 실행 중인 호출이나
bound 세션이 하나도 없을 때의 `--rollback`은 정지 rollback으로 처리하므로, 판별할 수 없는 프로세스가 있으면
기존처럼 거부한다.

세션 연속성을 확인할 때는 서로 다른 helper로 빌드한 두 release와 세 개 이상의 bound 세션을
사용한다. 각 호출의 시작부터 종료까지 시간을 재고, 호환 활성화·rollback·prune 중에도
기존 세션의 pair와 실제 호출 결과를 확인한다. 일반 hook의 제한은 12초, `SessionEnd`는
3초다. `scripts/test-runtime-v2-integration.mjs`의 격리 시험은 읽기 전용 control, MCP 초기화와
`tools/list`, claim-free `Read`의 hook 응답을 기록한다. Linux의 독립 PID namespace에서 Node 24로 실행할 때는
`NODE_OPTIONS=--test-isolation=none node --test scripts/test-runtime-v2-integration.mjs`를 사용한다.
이 설정은 Node 시험을 한 프로세스에서 실행해 별도 test-runner 부모가 inventory에 추가되는 것을 막는다.

`Read`에 승인 요청이 없을 때 enforce 모드의 `PostToolUse`는 `GUARD_REQUEST_NOT_FOUND`를
반환한다. 네 hook 모두 거부 0건이라는 수락 기준을 확인하려면 같은 후보의 보호된 대화형
세션에서 사용자가 실제 요청을 승인하고, 대응하는 `PostToolUse`가 `COMPLETED`인지 확인한다.
Codex C5는 후보가 생성한 기본 설정으로 MCP 초기화와 읽기 전용 호출을 별도로 확인한다.

후보 초기화 실패나 비호환 변경은 default를 그대로 둔다. 호환 전환 도중 프로세스가
중단되면 다음 --activate-compatible가 기록된 origin/destination, 실제 current,
shared fingerprint와 bootstrap을 확인해 확실한 미게시/게시 상태만 감사 이력으로
완료 처리하고 요청을 다시 검증한다. 알 수 없는 pending 기록이나 pointer 변경,
살아 있는 고아 lease 등은 계속 거부한다. 기록을 삭제하거나 강제 전환하는 옵션은 없다.

적용 범위와 제한:

- 기존 managed v1 설치의 최초 v2 이행은 `--activate` 뒤 정지 상태의
  `--migrate-codex-config`, `--refresh-bootstrap` 순서가 필요하다. 설치 흔적이 없는 host의
  최초 v2 활성화에는 이 이행 순서를 적용하지 않는다. 이미 실행 중인 unbound 세션을 자동
  편입하지 않는다.
- 고정 단위는 wrapper로 시작한 프로세스다. 같은 app-server를 공유하는 여러 채팅은
  같은 release를 사용하며, 새 버전을 사용하려면 독립 wrapper/서버를 시작해야 한다.
- 정지 배포는 기존 외부 서버에 접속하는 proxy, binding이 없는 consumer, PID/부모 관계나 lease가
  불확실한 consumer가 있으면 전환하지 않는다. 호환 전환은 위 「일반 세션을 연 채 배포하기」의 기준을 따른다.
- 마지막 검사 중 root가 종료되어 준비한 세션 목록이 달라지면 `DEPLOY_CONSUMERS_ACTIVE` /
  `root_membership_changed`로 중단한다. 세션 종료가 끝나면 같은 릴리스를 다시 검사할 수 있다.
- skills는 current/skills 링크를 유지하므로 기존 세션에서도 갱신된 문서를 읽을 수 있다.
  문서는 공존하는 이전 control 구현에서도 수행 가능한 절차여야 한다. 실행 스크립트,
  공유 영속 계약·stable router·공용 wiring·의존성이 바뀌는 업데이트에는 호환 전환을 쓰지
  않고 해당 변경이 지원하는 정지 배포 절차를 사용한다. generation 2 세대 helper의 내용
  변경은 이 제한에 포함되지 않으며 새 `bootstrapId` pair로 공존 전환한다.
- 별도 설치된 jhw-control-host와 SSH처럼 환경을 다시 만드는 경로는 binding 전달을 별도로
  지원해야 하며, 누락 시 거부된다.
- 실제 클라이언트의 환경 상속과 서버 공유 방식은 별도로 확인해야 한다. 격리된 Node
  클라이언트의 공존 시험을 개별 Codex 채팅의 무중단 지원 증거로 해석하지 않는다.
- 끝났거나 signal로 종료된 wrapper/entry의 binding 기록은 이후 entry가 자기 binding을
  등록하기 직전에 같은 namespace에서 회수한다. 세션 기록은 공용 세션 namespace, invocation
  기록은 그 entry가 쓰는 bootstrap 세대의 namespace가 대상이다. 평소에는 250ms 안에 후보를
  최대 4개 확인해 2개까지 회수하고, 기록이 960개(한도 1024개보다 64개 적은 값)를 넘으면
  1.5초 안에서 남은 기록이 960개가 될 때까지 회수한다. 한도까지 쌓였어도 한 번에 회수하는
  양은 최대 64개다. 같은 부팅에서 시작 시각이 일치하는 owner가 있거나 lease를
  쥔 프로세스가 남은 기록, 버려졌음을 증명하지 못한 생성 중 잔여물, 확인이 불확실한 기록은
  증거로 남긴다. 회수가 실패해도 entry는 실패하지 않으며, 등록 시 한도 검사가 그대로 판정한다.
- 이미 쌓인 끝난 기록은 다음 경로로 정리한다. 현재 세대의 기록은 위 entry 회수가 호출마다
  줄여 가므로 별도 명령이 없다. 이전 bootstrap 세대에 남은 기록은 그 세대가 아래 보존 조건에서
  벗어난 뒤 `--prune --apply`로 정리한다. 첫 실행은 그 세대의 끝난 기록만 회수하고 세대는
  남기며, 끝난 기록이 남지 않은 다음 실행에서 세대를 제거한다. entry 회수가 없는 이전
  release로 rollback하면 현재 세대의 자동 회수도 함께 멈춘다.
- 위 정리 경로에는 전제가 있다. 생성이나 retire 도중 끊겨 버려졌음을 증명하지 못한 잔여물
  (`.creating.*`·`.retired.*`)이 어느 v2 namespace에든 하나라도 남아 있으면 `--prune`
  (`--apply` 포함)과 `--activate-compatible`이 `DEPLOY_SESSION_INVALID`로 거부되고, entry
  회수도 그 항목을 지우지 않는다. `manifest.json`이 없고 비었거나 `lease`만 있는 항목은 `~/jhw-deploy.sh`가
  배포할 때 y/n 승인을 받아 `~/jhw-deploy-quarantine/`으로 옮긴다(위 「일반 세션을 연 채 배포하기」).
  그 밖의 잔여물을 정리하는 지원 명령은 없으므로 항목을 지우지 말고 보존한 채 수동으로 검토한다.

v1에서 stable router를 처음 도입하는 운영 순서는 다음과 같다. 각 mutation 명령은 별도
maintenance gate를 통과하며, Codex 설정 이행이 끝나지 않으면 bootstrap 이행을 거부한다.

```bash
./install.sh --prepare
./install.sh --status
./install.sh --activate '<exact retained RELEASE_ID>'
./install.sh --migrate-codex-config
./install.sh --refresh-bootstrap
```

이행은 v1 current와 원래 bootstrap의 검증된 anchor를 남긴다. 이후 새 release를 배포하면
helper가 그대로여도 그 release로 새 bootstrap 세대를 준비해 pair로 게시하므로 정지 refresh를 반복하지
않는다. v2 `--refresh-bootstrap`은 current pair와 stable router를 검증하는 no-op이다.

| 변경/상태 | 공개 경로 | live bound root·일반 호출 |
|---|---|---|
| 설치 흔적 없는 host의 generation 2 첫 설치 | `--activate RELEASE_ID` | 기존 root가 없다는 첫 설치 gate |
| managed v1 → generation 2 최초 이행 | `--activate` → `--migrate-codex-config` → `--refresh-bootstrap` | 정지 필수 |
| generation 2 세대 helper·설치기 구현 내용 변경, compatibility/MCP 계약 동일 | `--activate-compatible RELEASE_ID` | 허용. 기존 root와 실행 중 호출은 원래 pair 유지 |
| compatibility/MCP 계약이 같은 v2 predecessor | `--rollback` | 허용. 기존 root와 실행 중 호출은 원래 pair 유지 |
| 지문이 다르고 정지 전환의 router·wiring·영속 계약 및 MCP 검사를 통과한 v2 후보 | `--activate RELEASE_ID`, 복원은 `--rollback` | 정지 필수 |
| 공유 영속 계약 선언, stable router, host wiring 변경 | 별도 이행 절차 필요 | 정지 배포 대상에서 제외 |
| 최초 v2 pair → migration anchor의 v1 복원 | `--rollback` | 정지 필수 |

bootstrap 세대는 current, 즉시 predecessor, live root/invocation, pending journal, 최초 이행
anchor가 참조하면 보존한다. 그 밖에도 최근 세대 최소 1개와 30일 미만 세대를 유지한다.
`--prune`은 advisory plan이며 `--prune --apply`는 deploy·publication·세대 lease와 binding
record를 다시 검증하고, 복구 사본을 내구화한 뒤 미참조 세대만 정리한다. 잠금 뒤 새 후보가
나타나거나 후보의 동일성을 확인할 수 없으면 복구 기록 생성 전에 중단한다. 같은 세대에 새 공유
lease가 생겨 최종 후보가 0개면 삭제 0건을 반환하고 복구 기록을 만들지 않는다.
v2 current에서 실행 중인 세션과 함께 세대를 정리할 때에는 복구 사본 작성 후에도 current와
세션이 쓰는 릴리스·bootstrap·lease를 확인한다. 증거가 달라지면 다음 원본을 보존하고
`DEPLOY_PRUNE_PARTIAL`로 종료한다. 완료된 호환 journal은
retention receipt가 있을 때만 age/recent 정책의 후보가 된다. 거부·중단 evidence와 unresolved
pending은 보존하거나 전체 정리를 차단한다.

Codex에 개별 설치되는 skill/prompt 이름 집합이 달라지면 일반 activation/rollback으로 배선을
갱신하지 않는다. Codex topology 차이는
`DEPLOY_WIRING_TOPOLOGY_CHANGED` / `guarded_uninstall_reinstall_required`로 pointer 변경 전에
거부된다. 이 변경을 채택하려면 consumer가 없는 같은 maintenance window에서 다음 두
명령을 각각 gate에 통과시킨다.

```bash
./install.sh --uninstall
./install.sh --activate '<exact retained RELEASE_ID>'
```

재설치 검증 실패는 `DEPLOY_VALIDATION_FAILED` / `wiring_refresh_recovery_required`다.
retained predecessor가 있어도 unfinished wiring을 pointer rollback으로 복구할 수 없으며
`--rollback`은 `DEPLOY_RECOVERY_REQUIRED`로 거부된다. maintenance와 private evidence를
유지하고 operator가 wiring·helper·hook transaction 상태를 검토해야 한다.

`.jhw-runtime/releases/`, `activations/`, `bootstrap/`, 이전 helper directory와 완료·미완료
deployment journal은 자동 삭제하지 않는다. stage와 private evidence를 임의 cleanup하거나
임의 checkout의 mode를 완화해 trust 검사를 우회하지 않는다.

검증 뒤 admission 재획득은 consumer가 관측되지 않은 uncertainty·lock 경합만 최대
5회(200 ms 간격) 재시도한다. 전체 PID 관측 유지와 `recovery_blocked` 복구 경로의
설계 근거는 [배포 재획득 정책](docs/deployment-reacquisition-policy.md)에 기록한다.

공개 성공 결과는 `DEPLOY_PREPARED`, `DEPLOY_STATUS`, `DEPLOY_ACTIVATED`,
`DEPLOY_COMPATIBLE_ACTIVATED`, `DEPLOY_ROLLED_BACK`, `DEPLOY_UNINSTALLED`,
`DEPLOY_BOOTSTRAP_REFRESHED`, `DEPLOY_CODEX_CONFIG_MIGRATED`,
`DEPLOY_PRUNE_PLAN`, `DEPLOY_PRUNED`, `DEPLOY_ACTIVATION_RESTORED` 중 하나와
bounded release/consumer 정보만
포함한다. 오류도 PID, argv, 환경변수, 절대 경로, Task/session 좌표를 내보내지 않는다.

| 진단 | operator 조치 |
|---|---|
| `DEPLOY_ATOMIC_RENAME_UNSUPPORTED`, `DEPLOY_ATOMIC_RENAME_HELPER_FAILED` | Python3 경로·권한과 libc/kernel의 두 renameat2 연산 지원을 확인한다. 지원 검사 실패 시 live bootstrap/current는 변경하지 않는다. 진행 중 실행 실패라면 journal을 보존하고 동일 명령으로 복구한다. |
| `DEPLOY_ATOMIC_DESTINATION_EXISTS`, `DEPLOY_ATOMIC_RENAME_FAILED`, `DEPLOY_ATOMIC_RENAME_INVALID` | 목적지·보존 슬롯·journal을 지우지 않고 객체 경합 또는 실행 오류를 조사한다. 처음 설치는 같은 release의 `--activate`, 이행은 `--refresh-bootstrap`, legacy 복원은 `--rollback`이 해당 journal의 복구 명령이다. |
| `DEPLOY_CONSUMERS_ACTIVE`, `DEPLOY_INVENTORY_UNCERTAIN` | 정지 배포에서는 TUI와 app server를 시작하지 못하게 유지하고 supported consumer 또는 `/proc` 관측 불확실성을 해소한다. v2 정지 배포는 consumer가 보이지 않는데 관측이 불확실하면 점검마다 200 ms 간격으로 최대 5회 잰다. 그래도 `DEPLOY_INVENTORY_UNCERTAIN`으로 거부하면 잰 횟수 `samples`와 마지막 표본의 수치 `inventory`를 함께 낸다. `samples`가 5이면 두 가지를 확인한다. 프로세스를 짧은 주기로 만드는 작업이 있으면 멈춘다. 계속 떠 있는 프로세스를 읽거나 판별할 수 없는 경우에는 그 프로세스를 찾아 끝낸다. 설치기 출력에는 PID가 없으며, `~/jhw-deploy.sh`로 배포했다면 그 출력에 PID와 이유가 나온다. 그 뒤 같은 명령을 다시 실행한다. `--activate-compatible`에서는 세션을 모두 끄지 말고 「일반 세션을 연 채 배포하기」의 거부 조건에서 `reason`에 해당하는 프로세스만 정리한다. `--status`는 참고용이며 activation gate를 대체하지 않는다. |
| `DEPLOY_LOCK_CONTENDED`, managed entry의 `DEPLOY_MAINTENANCE` | 진행 중인 정상 작업이 끝나기를 기다린다. lock file을 지우거나 holder를 종료하지 않는다. |
| `DEPLOY_SOURCE_INVALID`, `DEPLOY_SOURCE_CHANGED`, `DEPLOY_UNTRUSTED_PATH`, `DEPLOY_RELEASE_INVALID`, `DEPLOY_CURRENT_CHANGED` | 승인 revision의 전용 canonical trusted runtime checkout과 retained manifest/pointer를 검사한다. 임의 tree를 `chmod`하거나 trust 검사를 완화하지 않는다. |
| `DEPLOY_SOURCE_CHANGED` / `publication_time_limit` | 파일이 바뀐 것이 아니라 게시 구간이 제한 시간(세션을 연 채 하는 배포와 rollback은 1초, 세션이 없는 배포와 rollback은 5초)을 넘었다. live는 그대로다. `--status`에서 이전 release와 복구 대기 0건을 확인하고 서버 부하가 낮을 때 같은 명령을 다시 실행한다. 이 `reason`은 이 구분이 들어간 뒤의 설치기만 표시하므로, 그 전 release의 설치기에서는 시간 초과도 `reason` 없이 나온다. |
| `DEPLOY_SOURCE_INVALID` / `ignored_source_files` | `--prepare`(또는 인자 없는 첫 설치)가 source 입력 아래 git이 무시하는 파일을 찾아 거부했다(복사·build 전 검사, 또는 build 중에 생긴 파일이면 build 뒤 재검사). release는 만들어지지 않는다. 오류는 경로를 내보내지 않으므로 checkout에서 `git ls-files --others --ignored --exclude-standard -- skills mcp-server/src mcp-server/scripts`(전체 입력 목록은 `scripts/runtime-store.mjs`의 `SOURCE_INPUTS`)로 확인하고(출력 중 `node_modules`·`dist` 등 제외 이름 아래 항목은 대상이 아니다), 그 파일을 지우거나 source 입력 밖으로 옮긴 뒤(정말 source라면 ignore 규칙을 고쳐 커밋한 뒤) `--prepare`를 다시 실행한다. |
| `DEPLOY_WIRING_TOPOLOGY_CHANGED` / `guarded_uninstall_reinstall_required` | maintenance gate 아래 `--uninstall`, 이어서 원하는 exact retained release의 `--activate`를 실행한다. |
| `DEPLOY_WIRING_CONFLICT` / `control_host`, `tui_root`, `pending_transaction`, `unsafe_parent`, `parent_unusable`, `control_link`, `hook_link`, `command_dir`, `skill_link`, `prompt_link`, `mcp_entry`, `hook_config`, `plan_unverified`, `adopt_source_invalid`, `adopt_env_unpreservable` | 첫 managed activation의 read-only plan이 변경 전에 거부했다. journal·pointer·HOME 변경은 없다. reason이 가리키는 대상(host 계약, TUI root, 남은 transaction, 부모 디렉터리, 기존 링크·MCP·hook 설정)을 operator가 정리한 뒤 같은 `--activate`를 다시 실행한다. |
| `DEPLOY_ARGUMENTS_INVALID` / `adopt_requires_first_activation` | 이미 managed wiring이 설치돼 있어 `--adopt-from`을 받지 않는다. 변경은 없다. |
| `DEPLOY_ARGUMENTS_INVALID` / `refresh_requires_managed_activation`, `refresh_installer_mismatch` | `--refresh-bootstrap` 전제 불충족이다. managed activation이 없거나, 이 checkout의 `scripts/runtime-entry.mjs`가 현재 release와 다르다. 변경은 없다. 먼저 activate하거나 현재 release를 만든 checkout에서 다시 실행한다. |
| `DEPLOY_VALIDATION_FAILED` / `bootstrap_restored` | generation 1 legacy refresh 경로에서 갱신한 helper 세트가 live validation에 실패해 refresh 전의 원래 세트를 그 고정 release에서 다시 설치하고 manifest가 원래와 같음을 확인했다. journal은 complete이고 실패한 세트는 `.bootstrap.previous.*`로 남는다. pointer와 wiring은 그대로다. |
| `DEPLOY_VALIDATION_FAILED` / `bootstrap_unchanged` | generation 1 legacy refresh 경로에서 live helper 세트가 refresh 전의 원래 세트와 같은 상태에서 validation이 실패했다(바이트가 이미 같았던 경우 등). journal은 complete다. refresh와 별개인 validation 원인을 검토한다. |
| `DEPLOY_RECOVERY_REQUIRED` / `bootstrap_restore_failed`, `bootstrap_unverified`, `bootstrap_install_unverified` | generation 1 legacy refresh 경로에서 live helper 세트가 검증된 새 세트도, 원래 세트도 아니라고 판단됐다. 원래 세트 재설치가 실패했거나(`restore_failed`), 원래 bootstrap이 없었거나(`unverified`), 설치 단계 실패 뒤 원래 세트로 남았음을 증명하지 못했다(`install_unverified`). journal은 pending으로 남아 다른 연산은 `DEPLOY_RECOVERY_REQUIRED`로 거부된다. 원인을 해소한 뒤 `--refresh-bootstrap`을 다시 실행하거나, journal의 `bootstrap` 기록과 `.bootstrap.previous.*`를 검토해 operator가 복원한다. |
| `bootstrap_install_failed` reason | generation 1 legacy refresh 경로에서 helper 설치 자체가 실패했지만 live 세트가 원래 세트 그대로임을 확인했다. journal은 complete다. 함께 온 code가 원인(release 무결성 등)을 가리킨다. |
| generation 1 legacy refresh 도중 중단된 `--refresh-bootstrap` | pending refresh journal이 남으면(예: `maintenance_reacquisition_failed`) 다른 연산은 `DEPLOY_RECOVERY_REQUIRED`로 거부된다. 같은 maintenance window에서 `--refresh-bootstrap`을 다시 실행하면 그 journal을 이어받는다. 재시도는 첫 시도 전에 live였던 세트를 복원 대상으로 삼고, bootstrap이 없어진 경우에도 새로 설치하며, 재시도가 거부되거나 실패해도 journal은 pending으로 남는다. 두 journal이 동시에 pending이면(이어받기 도중 중단) 모든 연산이 거부되므로 operator가 검토한다. |
| `DEPLOY_WIRING_FAILED` / `first_activation_rolled_back` | 첫 managed activation의 wire가 pointer 게시 전에 실패했다. 모든 known-wiring 경로가 preimage의 type·target·bytes·mode로, wire가 쓸 수 있는 디렉터리의 이름 목록이 시작 시점과 같아졌음을 확인했다(디렉터리 mtime은 다를 수 있다). 이번 wire가 만든 편집기 백업은 제거되고 기존 백업은 그대로다(prune은 finalize에서만 실행). `before.json`·`listings.json`을 담은 complete journal과 비활성 bootstrap이 남고, bootstrap은 재시도 때 재사용된다. 원인을 해소한 뒤 같은 `--activate`를 다시 실행한다. |
| `DEPLOY_RECOVERY_REQUIRED` / `publication_uncertain` | 첫 managed activation의 wire는 끝났지만 pointer 게시가 실패했고, pointer가 출발점에 그대로라고 증명되지 않았다(목적지로 이미 바뀌었거나 다른 pointer가 있거나 읽을 수 없음). 새 wiring이 이미 유효할 수 있어 HOME을 복원하지 않으며 journal은 pending으로 남는다. maintenance를 유지하고 operator가 `.jhw-runtime/current`와 HOME wiring을 검토한다. pointer가 출발점에 그대로이면 같은 경우가 `first_activation_rolled_back`으로 자동 복원된다. |
| `DEPLOY_RECOVERY_REQUIRED` / `wire_rollback_failed` | 실패한 첫 wire를 복원했다고 증명하지 못했다. pointer는 게시되지 않았지만 journal은 pending으로 남는다. maintenance와 evidence를 유지하고 operator가 HOME wiring을 수동 검토한다. wire 동안 HOME 루트 등 감시 디렉터리에 무관한 파일이 생겨도 fail-closed로 이 결과가 된다. 수동 복구 전에 pending journal의 `listings.json` 이름 목록을 실제 디렉터리 목록과 비교해 차이(`.jhw-quarantine.*` 포함)를 확인한다. |
| `DEPLOY_VALIDATION_FAILED` / `validated_rollback_required` | 기존 설치 완료 wiring을 유지한 managed pointer update 실패다. 새 session을 열지 말고 같은 maintenance window에서 `--rollback`으로 기록된 predecessor를 검증·활성화한다. |
| `DEPLOY_VALIDATION_FAILED` / `first_migration_recovery_required` | 첫 migration에는 predecessor가 없다. maintenance와 retained private evidence를 유지하고 operator가 초기 wiring을 검토한다. 자동 restore나 legacy rollback은 없다. |
| `DEPLOY_VALIDATION_FAILED` / `wiring_refresh_recovery_required` | guarded uninstall 뒤 재설치 검증 실패다. predecessor가 남아도 `--rollback`은 `DEPLOY_RECOVERY_REQUIRED`로 거부된다. maintenance와 evidence를 유지하고 operator가 wiring·helper·hook transaction을 검토한다. |
| `DEPLOY_VALIDATION_FAILED` / `rollback_recovery_required` | rollback 자체의 검증 실패다. 추가 `--rollback`은 `DEPLOY_RECOVERY_REQUIRED`로 거부된다. maintenance와 pointer·pending evidence를 유지하고 operator 수동 검토로 넘긴다. |
| `DEPLOY_RECOVERY_REQUIRED` | `--status`와 retained private evidence를 읽고 maintenance를 유지한 채 operator review로 넘긴다. 자동 restore, journal 삭제, `installed:true` 강제 설정은 하지 않는다. |
| `DEPLOY_PREDECESSOR_INVALID` | rollback 대상이 없거나 유효하지 않다. 임의 release를 predecessor로 대체하지 않는다. |
| `GUARD_HOOK_TIMEOUT` | Guard hook runner의 watchdog(SessionEnd 2초, 그 밖 8초)이 core를 종료시켜 PreToolUse·UserPromptSubmit·PostToolUse가 event 형태의 deny 또는 알림으로 끝났다(SessionEnd는 `{}`). 저장되는 값이 아니라 runner stdout에만 나온다. core가 느려진 원인(예: Registry 경합)을 확인하고 자동 재시도나 hook 제거는 하지 않는다. enforce에서는 core가 permit을 이미 소비한 뒤 runner가 core를 종료시켰을 수 있으므로 같은 호출을 재시도하기 전에 Guard request 상태를 확인한다. core가 죽거나 출력이 규격 밖인 경우는 `GUARD_UNAVAILABLE`로 그대로다. observe 모드에서도 이 경우는 차단이며, 동기 작업이 이벤트 루프를 막지 않는 한 core가 deadline(6,500 ms)에 먼저 답한다. observe는 중립 allow와 `deadline` 진단 행으로, enforce는 `GUARD_DEADLINE_EXCEEDED`로 답한다. |
| `GUARD_DEADLINE_EXCEEDED` | Guard core의 PreToolUse 결정이 프로세스 시작 후 6,500 ms 안에 끝나지 않았고 permit commit 경계를 아직 넘지 않아 enforce 모드가 이 코드로 deny했다. runner watchdog(8초)은 core를 띄운 직후부터 재므로 core 시계보다 조금 늦게 시작해 최소 1.5초의 여유가 있고, deadline 출력과 진단 기록은 약 7.0초 안에 끝나고, 느리거나 진단을 남긴 PreToolUse 결정은 출력과 제한된 진단 기록 뒤 core가 직접 종료(exit 0)를 요청하므로 느린 진단 I/O가 core를 watchdog까지 살려 두지 않는다. 관찰 모드는 같은 경우를 허용하고 진단 파일에 `deadline` 행만 남긴다. 저장되는 값이 아니라 hook stdout에만 나오며 `GuardDenyCode`·`ErrorReason`에는 없다. 느려진 원인(Registry·git·잠금 대기)을 확인하고 자동 재시도는 하지 않는다. |
| `DEPLOY_CHILD_SIGNALED` | `jhw-control-host`가 출력을 캡처하는 managed control child가 signal로 끝났다. 종료코드 75와 이 코드 한 줄이 stderr에 나오며 저장되지 않는다. child가 이미 stderr에 썼다면 launcher는 두 줄 이상을 보게 되어 이전과 같이 `CONTROL_OUTPUT_INVALID`로 보고한다. `board with`와 managed MCP selector는 기존대로 128+signal을 반환하고 아무것도 쓰지 않는다. |

Guard 결과는 deployment 성공과 별도다. activation 결과의 `unprotected: true`는 Project
Control 좌표가 전혀 없어 exact `INVALID_CONFIG` 경로로 Guard group을 활성화하지 않았다는
뜻이다. `jhw-control guard preflight`의 `NO-GO`는 검증되지 않은 protection 축이 남았다는
뜻이다. 둘 다 보호 완료로 기록하지 않는다. hook wiring이 존재하거나 activation이
`DEPLOY_ACTIVATED`를 반환했다는 사실만으로 Guard protection을 주장할 수 없다.

배포 기록은 기본적으로 30일과 최근 정상 기록 32개를 유지하며, 순서나 성공을 증명할 수 없는
기록·복구 증거는 보존한다. `--prune --apply`는 최대 64 MiB의 추가 복구 사본을 먼저 만들고
파일·디렉터리 sync와 bytes/hash/mode를 검증한다. 실패한 정리를 자동 재개하지 않는다.
자세한 한도와 중단 시 조치는 [배포 기록 보존 정책](docs/deployment-retention.md)을 따른다.

host observe 전환은 `$HOME/.config/jhw-control/guard-policy.json`의 canonical
`{"version":1,"mode":"observe"}`와 두 hook 설정을 같은 복구 단위로 관리한다. 정책과
`control.env`는 current-user-owned 단일 링크 `0600`이며 안전한 no-follow 부모를 요구한다.
좌표 env가 하나라도 있으면 파일과 섞지 않고 전체 env만 검증한다. 좌표 env가 없을 때만
명시 policy 아래의 data-only 11개 좌표를 Guard hook과 `guard status|preflight`가 사용한다.
일반 CLI와 credential launcher는 env-only다. policy가 없으면 기존 env 기반 모드를 유지한다.

`--guard-observe` 전환 계획은 정책과 hook을 바꾸기 전에 선택한 HOME의 `control.env`를
같은 안전 리더와 전체 좌표 값 검사로 검증한다. 파일이 없거나 불완전·불안전·잘못된 값이면
전환을 거부하고 기존 세 파일을 보존한다. 설치 프로세스에 상속된 좌표로 이 검사를 대신하거나
private 파일을 자동 생성·수정하지 않는다.

관찰 모드의 일반 Task/Claim 위반은 별도 필수 audit stream에 남기며, 전용 프로세스 잠금 안에서
같은 FD의 전체 형식·owner·mode·link를 검증하고 append·fsync·재검증한 뒤 허용한다. 관찰 모드의
PreToolUse는 Guard 자신의 실패(`GUARD_UNAVAILABLE`, `GUARD_PROTOCOL_MISMATCH`, 관찰 기록의 잠금·쓰기·손상·
8,192행 상한 실패)를 host policy가 observe로 확인되고 self-approval 사전 검사가 clear일 때 기록하고 허용한다.
다른 Registry writer의 `registry.lock` 경합은 `GUARD_UNAVAILABLE`과 reason `registry_state_lock`으로 기록한다.
관찰 기록 자체를 쓸 수 없으면 audit row 없이 허용하고 아래 진단 파일에 `unrecorded_allow`만 남기며 자동 수리하지
않는다. self-approval, 64 KiB를 넘어 검사할 수 없는 실행 command, 읽을 수 없는 `tool_input`은 계속 차단한다.
core 밖의 실패(runner timeout, core crash, shell fallback)는 정책과 사전 검사를 알 수 없으므로 차단한다.
enforce는 다음 세 경우만 거부 코드가 바뀌고 나머지는 그대로다. 형식이 잘못된 입력이나 해석할 수 없는 mode가
self-approval command를 포함하면 `GUARD_UNAVAILABLE` 대신 `GUARD_SELF_APPROVAL_DENIED`로, 검사할 수 없는 실행
command를 포함하면 `GUARD_UNAVAILABLE` 대신 `GUARD_PROTOCOL_MISMATCH`로 거부한다. self-approval 검사기가
`ShellClassificationError`가 아닌 예외를 던지면 예외가 전파돼 `GUARD_UNAVAILABLE`로 끝나던 것을
`GUARD_PROTOCOL_MISMATCH`로 거부한다. 기록 성공 뒤 optional legacy journal만 실패하면 warning을 반환한다.
진단은 request/key를 초기화하지 않으며 첫 유효 hook만 missing store를 준비한다.
모든 도구가 막혀 세션을 이어 갈 수 없을 때의 사용자 터미널 절차는
`docs/project-control/guard-break-glass.md`를 따른다.

관찰 모드에서 허용으로 바뀐 Guard 자신의 실패는 control state 디렉터리의 `guard-hook-diagnostics.v1.jsonl`에
한 줄씩 남는다. 이 파일은 어떤 release도 읽지 않으므로 이전 release로 되돌려도 열리지 않고 판정에 쓰이지 않는다.
state 디렉터리가 아직 없으면 만들지 않고, 잠금 없이 한 줄(1 KiB 이하, mode 0600)을 append하며 실패는 무시한다.
행은 `v`, `at`, `adapter`, `event`, `mode`, `kind`와 선택적 `code`·`elapsed_ms`·`fields`만 담고 session id와 경로는 없다.
진단 파일이 1 MiB에 닿으면 다음 행을 쓸 때 `guard-hook-diagnostics.v1.previous.jsonl`로 옮기고 새 파일에 이어 쓴다.
보관하는 것은 현재 파일과 직전 파일 두 개이며, 다시 차면 직전 파일을 바꾼다. 가득 찬 파일이 현재 사용자 소유의
mode 0600 단일 링크 일반 파일이 아니면 옮기지 않고 그 행을 남기지 않는다. 옮길 때도 잠금을 쓰지 않으므로 여러 hook이 동시에
상한을 넘으면 직전 파일의 내용이 사라질 수 있다.

| `kind` | 의미 |
|---|---|
| `unrecorded_allow` | Guard 실패(`code`)를 허용했고 관찰 audit row는 남기지 못했다. 관찰 기록이 상한·손상·잠금으로 막혔다는 신호다. |
| `deadline` | PreToolUse 결정이 6,500 ms deadline을 넘겼다. 관찰 모드는 허용했고 enforce는 `GUARD_DEADLINE_EXCEEDED`로 거부했다(`mode`로 구분). `elapsed_ms`를 함께 남긴다. |
| `latency` | PreToolUse 결정이 3,250 ms를 넘겨 끝났다(`elapsed_ms`). 결정 출력 뒤 7,000 ms가 지났으면 어떤 행도 쓰지 않는다. |
| `decode_failure` | hook 입력이 decode되지 않았지만 self-approval 사전 검사가 clear라 허용했다. 관찰 모드에서 hook 입력 형식이 바뀌어도 차단 없이 지나가므로 이 건수로 확인한다. |
| `unknown_fields` | Claude hook 입력에 Guard가 모르는 항목이 있어 무시했다. `fields`에 이름만 남기고 값은 남기지 않는다. 관찰·강제 두 모드에서 네 이벤트 모두 답을 출력한 뒤 기록하며, 같은 이름의 행은 파일마다 한 번만 쓴다. `SessionEnd`는 Guard mode를 쓰지 않으므로 그 행에는 `mode`가 없다. 필수 항목과 아는 항목의 검사는 그대로이고 Codex 입력은 모르는 항목을 계속 거부한다. 보안에 영향을 주는 항목이면 Guard에 반영해야 하므로 이 이름을 확인한다. |

건수 확인(`JHW_CONTROL_STATE_DIR`를 쓰면 그 디렉터리):

```sh
grep -oh '"kind":"[a-z_]*"' "$HOME/.local/state/jhw-control"/guard-hook-diagnostics.v1*.jsonl | sort | uniq -c
grep -h '"kind":"unknown_fields"' "$HOME/.local/state/jhw-control"/guard-hook-diagnostics.v1*.jsonl  # 새 항목의 이름
```

`unprotected: false`, `runtime_mode: observe`, `enforced: false`는 배선·관찰 상태이며 강제 보호 완료가 아니다.

전환 전후 세 파일의 bytes·mode와 frozen activation은 private `.deploy.*/before.json`에 보존된다.
정상 `--rollback`이 opt-in activation을 넘어갈 때만 원래 policy와 두 설정을 함께 복원한다.
중간의 일반 activation을 되돌릴 때는 관찰 모드를 유지한다. 이후 사용자가 바꾼 설정은 덮지 않고
복구를 중단한다. 중단된 reverse 복원은 같은 진행 기록에서 명시적으로 재개한다. 재개 시 파일과
parent, 진행 기록의 fsync 의무 및 exact link 귀속을 다시 확인한다.
불완전한 ready·알 수 없는 transaction/context·복수 pending은 증거를 보존해 수동 검토로 넘긴다.
구버전 호환은 새 driver가 retained 구버전 helper를 선택하는 경로이며, 구버전 installer 자체가
새 증거를 복구한다고 보장하지 않는다. bootstrap refresh만으로 Guard 배선이 전환되지는 않는다.

모든 canonical/legacy skill target과 same-name MCP entry는 이 저장소 소유임이 증명될 때만 교체한다. 다른 file/symlink/registration이 있으면 그대로 보존하고 install은 fail-closed한다. JSON/TOML 설정은 기존 mode를 보존한 private same-directory temp에서 fsync 후 atomic publish한다. Codex backup도 이 설치기의 명시적 namespace만 관리한다.

Claude/Codex hook의 canonical command는 다음 문자열이다. `$HOME` 값을 미리 보간하지 않고 double-quoted shell expansion으로 남기므로 공백·apostrophe·double quote가 포함된 HOME도 하나의 launcher argv가 된다.

```sh
"$HOME/.local/bin/jhw-control-hook" --adapter <claude|codex> --event <Event>
```

installer는 adapter별 canonical command만 자기 소유로 보며, Codex에 한해 이전 installer가 만든 exact legacy absolute launcher command도 소유로 인정한다. install은 소유가 증명된 Codex legacy만 canonical로 migration하고 uninstall은 exact owned variant만 제거한다. 유사 command, wrapper, matcher가 추가된 group, 다중 handler, 외부 group은 수정하지 않는다. 각 이벤트에서 Guard group은 맨 앞에 추가되며 기존 외부 group은 lexical byte content와 기존 상대 순서를 유지한다.

`jhw-control guard status`는 기존 Plan 2의 고정 `pending` coverage를 유지하며 설치 상태를 추론하지 않는다. 기존 검증의 Codex 0.153.4는 같은 이벤트의 matching synchronous local handler를 함께 실행하므로 local config에 Guard가 존재하거나 첫 위치라는 사실만으로 보호를 주장하지 않는다. `jhw-control guard preflight`의 Codex `enforced: true`는 `enforce` mode에서 네 이벤트마다 exact trusted synchronous Guard가 하나이고, Guard 외에 활성·실행 가능한 synchronous `command`/`mcpTool` handler가 없음을 read-only runtime inventory로 확인할 때만 가능하다. legacy wiring은 owned launcher가 이 저장소의 exact executable `scripts/jhw-control-hook`와 `mcp-server/dist/control/hook-adapter.js`를 가리켜야 한다. managed wiring은 canonical store ancestry의 bounded no-follow bootstrap manifest·helper bytes와 selected release의 wrapper/core digest를 함께 검증한 exact `bootstrap/jhw-runtime-hook` 관계여야 한다. 두 경우 모두 저장된 PreToolUse command의 bounded shell probe가 stderr 없이 exact `GUARD_PROTOCOL_MISMATCH` deny를 반환해야 한다. `command` variant의 `async: false`만 synchronous이고 `mcpTool` variant는 항상 synchronous다. 실행 가능한 foreign handler는 trusted 또는 managed 항목이며 untrusted·modified·disabled handler와 asynchronous command는 충돌로 보지 않는다. variant별 `command`/`async` 또는 `server`/`tool`, trust metadata, probe를 검증할 수 없으면 `enforced: false`/`NO-GO`다. project-source inventory는 이 명령을 실행한 current working directory 범위이므로 진단은 대상 worktree에서 실행한다. 미신뢰 훅 실행을 강제로 우회 허용한 별도 Codex 런타임은 이 판정의 전제 밖이므로 사용하지 않는다.

Claude `enforced: true`도 `enforce` mode에서만 가능하다. preflight는 standard `HOME/.claude` 설정 source(`CLAUDE_CONFIG_DIR`가 없거나 같은 절대 경로), 네 exact first-position group, 단일 owned launcher symlink와 executable core를 먼저 확인한다. global source는 filesystem root부터 `HOME/.claude`까지 전체 absolute directory chain을 descriptor-relative no-follow로 열어 root/current-user ownership과 group/world non-writable mode(root-owned sticky directory 제외)를 검증하되 마지막 `.claude`는 current-user-owned여야 하며, 읽은 뒤 같은 live pathname chain인지 다시 확인한다. `settings.json`도 current-user-owned regular 단일 link·group/world non-writable인지와 읽기 전후 identity/mode/size/time 안정성을 검증한다. launcher symlink, 그 exact target, core도 각 absolute parent chain을 같은 방식으로 열어 단일 link, executable regular type, bounded full-read 전후 안정성, current-path identity를 검증한다. 빌드는 새 `dist`를 `umask 022`로 생성하고 executable core를 정확히 `0755`로 고정한다. 또한 진단 cwd의 전체 parent chain도 같은 directory trust와 live-path 재검증을 통과해야 하며, filesystem root까지 Claude가 발견할 수 있는 `.claude/settings.json`과 `.claude/settings.local.json`을 열린 ancestor descriptor에 상대적으로 no-follow 조회한다. 현재 사용자 소유의 안정된 regular file이 아니거나 JSON·UTF-8·top-level `disableAllHooks` key가 모호하면 fail-closed하며, 어느 source든 명시 값이 정확히 `false`가 아니면 runtime probe를 시작하지 않는다. 다른 hook 내용은 실행하거나 probe 설정에 복제하지 않는다.

runtime probe는 PATH의 선택된 search entry chain과 해석된 Claude binary canonical target의 전체 parent chain에도 같은 owner/mode/type/link/full-read/current-path 안정성 검증을 적용한다. 검증한 executable handle을 child fd 3으로 상속하고 `/proc/self/fd/3` 또는 `/dev/fd/3`을 실행하므로 검사 뒤 pathname 교체가 다른 inode를 실행하게 만들 수 없다. 그 상태에서 exact owned `UserPromptSubmit` command와 동기화 blocker만 explicit `--settings`로 전달하고, settings file이 없는 private `0700` config/cwd에서 `claude -p --restricted`를 실행한다. blocker는 owned command의 완료 signal을 기다린 뒤 종료하므로 Claude의 matching-hook 병렬 실행에서도 두 응답이 모두 관찰되어야 한다. managed policy는 Claude의 restricted-mode 계약대로 계속 적용된다. 원래 `HOME`은 canonical launcher 확장에만 유지되고 child environment는 고정된 실행 PATH와 locale에 필요한 값만 allowlist하며 Claude app/session state는 임시 config로 격리해 종료 후 삭제한다. repository hook과 독립 blocker가 각각 정확히 한 번 실행되고, 실제 Claude stream의 stdout/stderr/newline shape와 모델 turn·API 시간·비용·model usage가 모두 0인 종료인지 검증한다. 이 실제 restricted invocation의 성공으로 현재 설치 binary의 필요한 capability도 함께 확인하므로 별도 version 문자열을 신뢰하지 않는다. 그 뒤 exact `PreToolUse` command 문자열을 다시 확인하고 `/usr/bin/bash`로 owned launcher와 고정 argv를 private cwd에서 직접 실행해 bounded `GUARD_PROTOCOL_MISMATCH` deny를 확인한다. 두 probe는 ambient shell, Project Control 좌표, nested Claude session, `NODE_OPTIONS`, 실 credential/provider를 상속하지 않고 non-network dummy API key, strict empty MCP config, timeout, 출력 한도를 사용한다. 추가 owned group, malformed stream, 비용/turn 발생, config override, command probe 실패는 `enforced: false`/`NO-GO`다. owned `UserPromptSubmit` 응답은 `additionalContext`와 `systemMessage`의 첫 줄이 모두 `NO_STATE_CHANGE`일 때만 정상이다. 이 probe 입력은 unlock이 아닌 prompt라 `APPROVED`가 나올 수 없고, Guard 실패 출력(static·runner·deadline·side deny)은 첫 줄이 bare `GUARD_*` 코드이므로 출력 모양만 맞는 실패 응답은 `enforced: false`가 된다. 이때 관찰한 첫 줄이 `GUARD_[A-Z0-9_]` 형식이면 `adapter_coverage.claude.probe_code`에 그대로 싣는다(정상이면 이 키는 없다). `adapter_coverage.claude.unchecked_input_events`는 항상 `["PreToolUse","PostToolUse","SessionEnd"]`이며, probe가 hook 입력 해석을 확인하지 않는 이벤트를 밝힌다. 실제 Claude PreToolUse는 모델 turn이 필요해 zero-turn·zero-cost probe가 만들 수 없으므로 MCP 도구 입력, PostToolUse, SessionEnd 입력의 drift는 preflight가 잡지 못한다(PreToolUse command probe는 입력 없는 고정 deny만 확인한다). 두 키는 Claude 항목에만 있고 `scripts/install-wiring.sh` 검증도 이 두 키만 추가로 받는다. `execution_recheck`는 두 adapter 모두 아직 `pending`이다.

Claude/Codex hook 등록은 설치기가 hook을 임의 신뢰하지 않는다. 설치된 adapter의 설정 root는 current-user-owned real directory여야 하며 symlink·non-directory·소유자 불일치는 install과 uninstall 모두 transaction 탐색·할당 전에 거부한다. 중첩된 ownership key까지 중복 없는 exact group만 소유하며 모호한 JSON과 fatal UTF-8 검증을 통과하지 못한 raw bytes는 fail-closed하고 malformed backup도 byte-exact하게 남긴다. 설치 마지막 preflight의 정형 `NO-GO`(exit 78)는 검증되지 않은 축이 남았다는 fail-closed 진단이므로 그대로 표시하고 설치는 완료하지만 보호 완료를 뜻하지 않는다. Project Control/Guard 환경 설정이 하나도 없는 기본 설치는 public diagnostic의 exact `INVALID_CONFIG`만 `UNPROTECTED`로 분류하고 필수 좌표 설정 안내와 함께 완료한다. 이때 launcher·스킬·MCP는 설치하지만 Guard hook group은 활성화하지 않으며, 두 adapter의 이전 exact owned group만 제거하고 외부 hook은 보존한다. 좌표를 설정한 뒤 installer를 다시 실행해야 Guard group이 등록된다. required/optional을 불문한 일부 명시 설정, invalid Guard mode, malformed/non-Guard output, 또는 다른 실행 실패는 설치를 중단하고 이번 실행이 추가한 두 hook config와 launcher를 함께 원상 복구한다. PostToolUse adapter의 `ok: true`는 승인된 invocation이 transport event까지 도달해 exact Guard correlation을 닫았다는 뜻일 뿐, tool의 업무 성공을 뜻하지 않는다.

hook config 등록·rollback·uninstall과 launcher symlink 제거는 current-user-owned real parent를 no-follow로 열고 retained descriptor에 고정한 same-parent private `0700` namespace(`.settings.json.jhw-txn.*`, `.hooks.json.jhw-txn.*`, `.jhw-control-hook-link-txn.*`)를 사용한다. 논리 parent path가 열린 뒤 다른 directory나 symlink로 교체되어도 작업은 처음 연 directory 밖으로 이동하지 않으며, launcher transaction은 반환 직전 논리 parent가 같은 inode·owner·mode인지 다시 확인해 교체를 실패로 남긴다. Claude transaction은 Codex 등록과 최종 preflight가 끝날 때까지 finalize하지 않으므로 뒤 단계 실패 시 두 설정을 함께 되돌린다. Node는 live path를 capture하기 전에 intent를 fsync하고, capture 후 실제 type·mode·identity와 exact bytes를 `0600` manifest/evidence에 기록한다. symlink/FIFO는 follow하지 않고 exclusive hard-link로 원 객체를 복구한다. launcher 제거도 owned symlink를 private `captured-link`로 atomic rename한 뒤 identity/target을 재검증하며, 경합 교체된 외부 object는 absent live path에만 no-clobber republish한다. winner가 있으면 덮어쓰거나 지우지 않고 evidence를 보존한다. 경합 중 capture된 directory는 Node 표준 API로 안전한 no-clobber rename을 할 수 없으므로 private `captured-live` subtree와 launcher를 보존하고 `manual recovery required`로 중단하며, live path를 복구했다고 주장하지 않는다. rollback의 live candidate도 이동 전에 별도 intent를 fsync한다. 이동 직후 기록이 끊기면 recovery는 live parent와 transaction directory를 먼저 fsync하고 surviving `candidate-live` identity를 manifest에 인수한 뒤, 종류와 무관하게 exact candidate 경로와 launcher를 보존한 `manual-recovery-required` 상태에서 중단한다. Node의 pathname-only hard-link API로는 기록한 inode와 이후 publication source를 원자적으로 결속할 수 없으므로 이 interrupted-intent 경로는 live config를 자동 재게시하지 않는다. 정상적으로 중단 없이 진행되는 등록·복구·rollback만 준비된 inode를 absent live path에 exclusive link하는 방식으로 publish한다. 그 사이 다른 path가 생기면 해당 winner를 덮어쓰거나 지우지 않고 launcher와 original/published/candidate evidence를 보존한다. 어느 namespace든 기존 transaction directory가 남아 있으면 다음 install/uninstall은 새 transaction을 만들기 전에 그 exact path를 안내하고 fail-closed한다.

helper 결과나 fsync가 불명확한 경우 installer는 현재 path 상태를 단정하지 않으며, 검증된 manifest의 존재하는 evidence 경로와 실제 mode만 안내한다. register와 unregister 모두 inspector가 durable `manual-recovery-required`와 실제 `captured-live`를 확인하면 helper 종료 코드와 무관하게 그 exact evidence를 선택한다. rollback은 재검증된 durable stage와 실제 `candidate-live`, launcher 제거는 전용 manifest stage와 실제 `captured-link`를 기준으로 안내한다. 따라서 stage commit 직후 helper가 비정상 종료해도 해당 exact 경로를 표시한다. parent fsync 전에 실패한 `rollback-capture-intent`도 검증 가능한 candidate가 남아 있으면 내구성 완료를 주장하지 않은 채 그 경로와 live unknown/absent 상태만 안내한다. live config를 exclusive link하고 parent를 sync한 뒤 private `published-ready`를 떼기 전에는 `activation-detach-intent`와 exact delete target을 먼저 기록한다. 중단 시 이 stage만 `published-ready` 하나의 누락을 허용하므로 surviving live config와 transaction evidence를 검사할 수 있지만, installer는 완료를 주장하지 않고 launcher와 private transaction을 보존한다. finalize는 각 artifact의 recorded identity와 durable delete-intent를 확인해 재시도하고 unexpected loss/substitution을 삭제하지 않는다. transaction directory 제거 뒤 parent fsync가 실패하면 evidence가 제거됐다는 사실과 durability 미확인 상태를 그대로 알리고 launcher를 유지하며, evidence가 보존됐다고 말하거나 완료를 주장하지 않는다. Gemini/OpenCode Guard는 현재 지원하지 않는다.

`allowNewTags: true`의 자동 태그 등록은 스키마 전체 옵션을 전송한다. public API가
옵션 100개 상한으로 거부하면 Notion 화면에서 옵션을 추가한 뒤 다시 저장하도록
안내한다. [실측 결과와 대응 절차](docs/notion-multi-select-option-limit.md)를 참조한다.

### 전담 서비스 UID로 세션을 유지하는 관리형 옵션

관리형 모드는 전담 서비스 UID가 소유한 별도 v2 설치에서 쓴다. 기존 사용자 UID는
MCP, Control, Guard hook을 자신의 HOME과 Registry 설정으로 실행한다. 서비스는 Unix 소켓에서
요청 프로세스의 UID와 세션 후손 여부를 검증하고, 그 세션에 고정된 릴리스의 번들만 전달한다.
새 세션은 현재 릴리스를 선택한다. 이미 결속된 세션의 호출은 처음 선택한 릴리스를 사용한다.

같은 Linux PID namespace에서 pathname `SOCK_SEQPACKET`, `SO_PEERPIDFD`, `SCM_CREDENTIALS`
및 pidfd를 사용할 수 있어야 한다. 전담 UID로는 관리 서비스와 배포 명령을 실행한다.
관리자가 고정 버전의 `scripts/` 실행 파일과 라이브러리를 root 소유의 쓰기 제한 경로에 설치하고,
root 소유의 읽기 가능한 프로필을 준비한다. 프로필의 `node`는 root가 소유한 실제 Node 실행 파일이다.
별도 서비스 저장소에 v2 첫 활성화를 완료한 뒤 서비스가 소유한
`.jhw-runtime/v2/managed-invocations` 디렉터리를 `0700`으로 준비한다.
소켓의 상위 디렉터리는 다른 사용자가 경로를 탐색할 수 있고 전담 UID만 쓸 수 있게 설정한다.

~~~json
{
  "version": 1,
  "serviceUid": 61002,
  "clientUid": 1003,
  "repositoryRoot": "/srv/jhw-managed/checkout",
  "serviceHome": "/srv/jhw-managed/home",
  "socket": "/run/jhw-managed/runtime.sock",
  "node": "/usr/local/bin/node"
}
~~~

관리형 CLI는 지정한 UID에 따라 명령을 받는다. 첫 `session --` 뒤에 기존 사용자로 시작할
프로그램을 지정한다. MCP 설정과 hook 명령은 같은 profile의 `invoke`를 사용해야 한다.

| 실행 UID | 명령과 용도 |
| --- | --- |
| 서비스 | `serve`로 소켓과 세션 등록을 연다. |
| Notion 중계 전담 UID | `serve-notion`으로 등록된 Notion 연결의 읽기 작업을 제공한다. |
| 기존 사용자 | `session -- PROGRAM ...`으로 새 세션을 시작한다. |
| 기존 사용자 | `invoke mcp`, `invoke control ...`, `invoke hook --adapter codex --event EVENT`를 세션 안에서 실행한다. |
| 서비스 | `deploy -- --prepare`, `deploy -- --status`로 후보를 준비하거나 상태를 본다. |
| 서비스 | `deploy -- --activate-compatible RELEASE_ID`, `deploy -- --rollback`으로 호환 pair를 전환한다. |
| 서비스 | `deploy -- --prune`으로 대상을 보고 `deploy -- --prune --apply`로 회수한다. |

~~~bash
/usr/bin/python3 -E -s -B /opt/jhw-managed/scripts/runtime_managed.py --profile /etc/jhw-managed.json serve
~~~

관리형 게시와 회수에는 기존 v2 publication lock, 세션 인덱스, generation lease와 저널을 사용한다.
서비스가 번들을 넘기기 전에 실행 기록을 저장하고, 해당 사용자 프로세스가 종료될 때까지 독립 holder가
관련 lease를 보유한다. 재시작 때 실행 기록이 남아 있으면 새 등록을 `DEPLOY_MANAGED_RECOVERY_REQUIRED`로
중단한다. 회수하려는 세대에 실행 기록이 있으면 그 세대를 보존한다. 관리형 저장소에 일반 설치 명령으로
전환이나 회수를 요청하면 `DEPLOY_MANAGED_MODE_REQUIRED`를 반환한다.

#### 관리형 Notion 중계와 시작 명령

배포 서비스와 기존 사용자에서 분리된 UID가 Notion 키를 보관한다.
`keyFile`은 해당 UID가 소유한 쓰기 제한 디렉터리 안의 `0600` 파일이다.
이 파일에 키만 한 줄로 둔다. 이 설치에 쓰는 키는 사용자의 셸, `.env`, Codex MCP 환경에 설정하지 않는다.

관리자는 기본 프로필 옆에 root 소유 `/etc/jhw-managed.json.notion.json`을 둔다.
소켓 상위 디렉터리는 중계 UID가 소유하고, 배포 서비스가 탐색할 수 있어야 한다.
`routes`는 이 릴리스의 `DATABASE_SCHEMAS`에서 사용하는 데이터베이스와 데이터 소스의 연결 목록이다.

~~~json
{
  "version": 1,
  "credentialUid": 61003,
  "socket": "/run/jhw-notion-reader/relay.sock",
  "keyFile": "/var/lib/jhw-notion-reader/notion.key",
  "routes": [
    {"databaseId":"4430fcd4-bfba-4a46-9a1b-4520db86e883","dataSourceId":"d45ed33c-26ee-45be-ad9c-513db7c422e0"},
    {"databaseId":"4e5ba7f0-b9cc-4171-84a7-f4e430abaf57","dataSourceId":"634f7b00-b7a2-447b-9514-a109b57557a8"},
    {"databaseId":"6c9fbc24-c5fb-4ca9-aa61-781cacc7ecfd","dataSourceId":"c1d8d3c3-538e-40a9-a306-2b694a4d8ff9"},
    {"databaseId":"ec68d6c6-6e8e-47e6-9e8c-85d13b9f1461","dataSourceId":"6a4615db-ba17-44a8-b3c7-6688dce9c2fa"},
    {"databaseId":"979a9412-73d9-4fa4-be0e-cbcafc0a2505","dataSourceId":"2917f7ce-c7a7-4301-a2fc-48137876c9a7"}
  ]
}
~~~

중계 UID에서 보호 서비스를 시작한다. 배포 서비스가 시작할 때 중계 프로필을 읽는다.
중계는 프로필에 지정한 배포 서비스 UID의 요청을 받는다. 배포 서비스는 기존 사용자의
세션과 실제 호출 프로세스를 대조하고 처음 고른 릴리스와 bootstrap을 사용한다.

~~~bash
/usr/bin/python3 -E -s -B /opt/jhw-managed/scripts/runtime_managed.py --profile /etc/jhw-managed.json serve-notion
~~~

Codex의 `jhw-notion` MCP 항목은 기존 사용자로 같은 프로필의 `invoke mcp`를 실행한다.

~~~toml
[mcp_servers.jhw-notion]
command = "/usr/bin/python3"
args = ["-E", "-s", "-B", "/opt/jhw-managed/scripts/runtime_managed.py", "--profile", "/etc/jhw-managed.json", "invoke", "mcp"]
env_vars = ["JHW_RUNTIME_SESSION_BINDING"]
~~~

기존 사용자로 관리형 세션을 시작한다.

~~~bash
/usr/bin/python3 -E -s -B /opt/jhw-managed/scripts/runtime_managed.py --profile /etc/jhw-managed.json session -- codex
~~~

중계는 검색, 등록된 데이터 소스 쿼리, 페이지·데이터베이스·데이터 소스 조회, 하위 블록 목록을 제공한다.
관리형 MCP의 Notion 변경 요청은 거부한다. `invoke control preflight`는 중계에 등록한 DB와
데이터 소스가 실제 Notion에서 서로 연결되는지 검증한다. 중계에 연결할 수 없으면 MCP 조회는
`NOTION_MANAGED_UNAVAILABLE`로, Control의 Notion 검사는 `NOTION_GUARD_INDETERMINATE`로 끝난다.
중계를 다시 시작하면 살아 있는 관리형 세션에서도 다음 조회를 새로 요청할 수 있다.

#### 관리형 배포 검증

- **PR 심사**에서 격리된 관리형 실물 시험 `scripts/test_runtime_managed_acceptance.py --trials 1`을
  독립적으로 실행하고 관련 회귀를 검증한다. 일반 모드 통합 시험은 관측 불확실로 중단됐을 때
  포인터, 세대, lease, 실행 중인 세션의 보존을 확인한다.
- **배포 전 수락**은 최종 후보의 소스로 같은 격리 시험을 `--trials 10`으로 연속 실행한다.
  네 세션을 유지한 A→B→A와 C 회수, hook 제한 시간, 중계 중단·재시작을 10/10회
  확인하고 후보 Git SHA, 실행 로그, 종료코드를 남긴다.
- **배포 후 수락**은 새 기본 설정으로 시작한 보호 세션의 C5 MCP 초기화와 읽기 전용
  조회를 확인한다. 사용자가 실제 요청을 승인한 뒤 대응하는 `PostToolUse`가
  `COMPLETED`이고 네 hook의 거부가 0건인지 확인한다. 이미지 전용
  `UserPromptSubmit`(#253 item12)도 확인한다.

#### 첫 관리형 설치와 중계 경계 전환

운영자는 심사를 마친 커밋 하나에서 서비스 checkout과 보호 스크립트를 준비한다.
보호 스크립트의 목록은 `scripts/runtime_managed_profile.py`의
`require_protected_programs`에 있다. 이 대상을 git의 파일 모드대로 root 소유 디렉터리에
설치하고, 설치 파일을 해당 커밋의 바이트와 대조한다. Node 경로와 프로필은 심볼릭 링크 없이
지정한다.

| 경로 | 소유 및 모드 |
| --- | --- |
| 서비스 checkout, HOME, runtime socket 상위 디렉터리 | 배포 서비스 UID. 그룹과 다른 사용자의 쓰기를 제한한다. |
| `.jhw-runtime`, `v2`, `v2/managed-invocations` | 배포 서비스 UID, `0700` |
| 두 프로필 및 보호 스크립트 | root. 프로필은 실행 UID가 읽을 수 있는 `0644` 일반 파일로 둔다. |
| Notion socket 상위 디렉터리, 키 파일 | Notion 중계 UID. 배포 서비스는 socket 경로를 탐색할 수 있고, 키 파일은 `0600`이다. |

1. 배포 서비스로 별도 checkout과 HOME에서 `--prepare`를 실행해 정확한 릴리스 ID를 기록한다.
   `--status`로 소비자와 pending 상태를 확인한 뒤 승인된 첫 `--activate`를 실행한다.
   v2 선택을 확인한 다음 `v2/managed-invocations`를 준비한다.
2. 기존 전담 관리형 설치의 보호 스크립트를 중계 이전 버전에서 바꿀 때는 그 설치의 세션과
   실행 기록이 모두 정리된 상태에서 전환한다. 중계 계약이 다른 릴리스의 호환 전환은
   `DEPLOY_COMPATIBILITY_MISMATCH`로 중단된다. 새 실행기는 키 없는 경로를 지원하는
   MCP·preflight 번들을 검증한다.
3. 새 세션을 열기 전에 키와 두 프로필을 확인하고 중계, 배포 서비스 순서로 시작한다.
   새 관리형 시작 경로에 MCP와 Guard hook을 연결한다. 한 세션에서 `invoke control preflight`와
   MCP 조회를 확인한다. 같은 세션의 실제 승인 요청으로 `PostToolUse`와 C5를 검증한다.
4. 시작 또는 검증이 실패하면 새 세션 등록을 보류하고 해당 설치의 상태와 복구 기록을 확인한다.
   변경은 확인된 유지보수 절차와 해당 릴리스의 승인 범위에서 복구한다.

### Notion API Key 설정

일반 설치의 bootstrap MCP에서 사용하는 checkout에 키 파일을 둔다.

```bash
cp mcp-server/.env.example mcp-server/.env
# .env 파일에 NOTION_API_KEY 입력
```

Notion Integration 생성: https://www.notion.so/my-integrations

## 제거

```bash
./install.sh --uninstall
```

`jhw-control`, `jhw-control-hook`, 정확히 소유한 Claude/Codex hook group, 네 TUI의 canonical/legacy link, MCP registration은 이 저장소 소유일 때만 제거된다. 다른 파일, link, hook group, same-name MCP entry, backup은 덮어쓰거나 삭제하지 않는다. Claude/Codex 설정 root가 symlink·non-directory·외부 소유이면 private transaction을 만들기 전에 제거를 중단한다.

## MCP 도구

| 도구 | 설명 |
|------|------|
| `jhw_recall` | 로컬 캐시 우선 회상 (미스 시 Notion 검색) |
| `jhw_search` | Notion 통합 검색 |
| `jhw_status` | 워크스페이스 현황 조회 |
| `jhw_context` | 프로젝트 컨텍스트 로드 |
| `jhw_history` | 프로젝트 타임라인 조회 |
| `jhw_history_by_id` | Projects DB 페이지 ID로 프로젝트 타임라인 조회 |
| `jhw_retrieve` | 주제별 결정·지식·문서 본문 스니펫 조회 |
| `jhw_fetch` | 페이지 전체 본문을 구조 보존 Markdown으로 조회 |
| `jhw_record` | DB에 레코드 생성 |
| `jhw_note` | Knowledge Base에 메모 |
| `jhw_append` | 기존 페이지 끝에 보강 heading·본문 append |
| `jhw_delete` | 레코드 폐기(archive)/휴지통(delete) |
| `jhw_start` | 프로젝트 시작 (원스톱) |
| `jhw_close` | 프로젝트 종료 + 회고 |
| `jhw_report_preview` | 기간별 업무 보고서 미리보기 |
| `jhw_report_export` | 보고서 출력(redmine/markdown/json) + 선택 저장 |

### `jhw_fetch` 계약

- 입력: `pageId`(Notion page UUID 또는 URL), 선택 `maxCharacters`(1~200,000자, 기본 100,000자).
- 동작: 페이지 메타데이터와 모든 top-level block 페이지를 읽고, `has_children` block을 끝까지 재귀 조회한다. 모든 Notion 호출은 공통 `callNotion` retry/rate-limit/error 경로를 사용하며 페이지를 변경하지 않는다.
- 출력: JSON의 `pageId`, `url`, `title`, `markdown`, `truncated`, 기본 사유 `truncation`, 전체 사유 배열 `truncations`, `metadata.blocksRead`, `metadata.characters`, `metadata.maxCharacters`.
- 구조: heading, 목록, 체크박스, 인용, callout, code, divider, 표와 중첩 깊이를 Markdown으로 보존한다.
- 절단: 문자 한도는 `reason=max_characters`와 `atCharacter`를, 내부 10,000-block 안전 한도·비정상 pagination·partial/unsupported block은 해당 reason과 `blockId`/`depth`를 반환한다. 둘 이상이면 구조 조회 사유가 `truncation`에 우선하고 모든 사유가 `truncations`에 남는다. `truncated:false`일 때만 본문이 완전하다.

## 스킬 (커맨드)

TUI에서 `/jhw:` 접두사로 사용. 통합 진입점 위주:

```
/jhw:save     — 확정 정보 즉시 저장 (record/note/delete 흡수, DB 자동 판별)
/jhw:recall   — 통합 회상 (search/context/history 자동 판별)
/jhw:project  — 프로젝트 시작/종료 (--start / --close)
/jhw:task     — 명시적 Project Control Task 시작·재개·종료·복구
/jhw:portfolio — 명시적 Project Control status/export/preflight
/jhw:review   — 세션 마무리 리뷰 (저장 후보 추출 + 저장가치 평가)
/jhw:match    — 신규 후보를 기존 Notion과 대조 (중복/보강/유사)
/jhw:compact  — 저장 레코드 사후 정리 (합치기 + 요약 + 폐기 평가)
/jhw:report   — 일/주/월 업무 보고서 (preview → export)
/jhw:status   — 워크스페이스 현황
/jhw:import   — Notion 검색 결과를 로컬 memory로 불러오기
/jhw:cclog    — Claude Code 세션 대화 기록 조회 (Notion 아님)
/jhw:pr       — PR 생성·head-scoped AI 리뷰·필수 게이트·조건부 머지
/jhw:issue    — 좁은 GitHub Issue 생성·지원 reviewer 요청·bounded wait
/jhw:commit   — Change Evidence Contract v1 커밋 작성 (직접 커밋·PR 작업 공용)
```

`/jhw:issue`, `/jhw:pr`, `/jhw:commit`은
[Change Evidence Contract v1](https://github.com/jhw7500/automation/blob/0d97a63891ba4473a3a189eae643f8059b76eb56/docs/change-evidence-contract-v1.md)의
Issue·PR·commit 필드를 작성한다. 계약 버전은 `v1`, 참조 validator는 automation
`0d97a63891ba4473a3a189eae643f8059b76eb56`에 고정한다. 실행하지 않은 검증은
결과를 만들지 않고 `Not run: <사유>`로 기록한다. 직접 커밋에는 확인된 Issue를
연결하고, PR 본문에는 Issue 번호 또는 URL을 연결한다.
Issue·PR 생성 경로는 GitHub API에서 해당 commit의 정본 Python validator를 읽어
비공개 임시 파일에서 실행한 뒤 변경한다. 이 읽기나 검증이 실패하면 생성·push 전에
중단한다. 실행 환경에 `gh`와 `python3`가 필요하다.

`jhw-commit`은 새 스킬 이름이므로 Codex 설치의 개별 skill/prompt 링크 집합이 바뀐다.
기존 설치에 이 버전을 적용할 때 일반 `--activate`는
`DEPLOY_WIRING_TOPOLOGY_CHANGED`로 거부될 수 있다. 준비한 release와 사용 중인
consumer가 없는 유지보수 상태를 확인한 뒤 위 배포 절차의 guarded
`--uninstall` → `--activate '<exact retained RELEASE_ID>'`를 따른다. 실제 배포는
별도 승인 후 수행한다. Claude Code·Gemini CLI·OpenCode의 디렉터리 링크는
release 전환 시 새 스킬을 가리킨다.

Issue 생성·리뷰 대기와 Task 종료 계약은 `skills/claude/scripts/issue-contract.sh`와
`task-finish.sh`에 있다. 긴 shell 코드를 복사하지 않고 설치된 파일을 직접 실행한다.
PR 계약은 같은 디렉터리의 `pr-review-mode.sh`·`pr-round-contract.sh`·`pr-round-execute.sh`에
있으며, 실행하지 않고 이 순서로 같은 셸에 `source`한다. 열린 PR에서 고른 리뷰어에게만 리뷰를
요청하고 답을 기다릴 때는 같은 디렉터리의 `pr-review-request.sh`를 직접 실행한다.
Claude·Gemini·OpenCode는 설치된 `jhw/scripts/`, Codex는 각 스킬의 `references/`에서
같은 파일을 사용한다. 정확한 `$HOME` 경로와 인자는 `skills/claude/issue.md`,
`skills/claude/task.md`, `skills/claude/pr.md`를 따른다. Issue 생성과 대기는 한 프로세스에서 연결되고,
실제 Task 변경은 계속 `jhw-control-host`가 담당한다. 새 bootstrap 진입점과 공용 HOME 링크는
추가하지 않는다. helper는 release의 hash·mode 검증 대상이며, helper가 없는 이전 retained
release의 검증·rollback 계약도 유지한다.

PR·Task 스킬의 단계별 규칙은 `skills/claude/guides/`에 있고, 본문의 표가 어느 단계에서 어느 파일을
먼저 읽을지 정한다. Claude·Gemini·OpenCode는 설치된 `jhw/guides/`, Codex는 각 스킬의 `references/`에서
읽는다. 파일이 없으면 멈추고 배포 누락으로 보고한다.

helper와 안내 파일의 참조 생성은 `node --test scripts/test-skill-runner-references.mjs`로,
실제 실행 계약은 Issue·Task·PR 스킬 계약 테스트로 검증한다.

PR 리뷰 정책 예시:

```text
/jhw:pr --review              — 저장소 설정과 무관하게 현재 head AI 리뷰 요청
/jhw:pr --no-review           — review:skip 적용, AI 리뷰 생략
/jhw:pr --review --auto-fix   — 최대 5라운드 수정·재리뷰
/jhw:pr --review --approve-app-review codex:<token>
                              — Codex App 정상 리뷰 3회 뒤 현재 snapshot의 1회 요청 승인
/jhw:pr --review --override-app-review codex:<token> --override-reason "<reason>"
                              — 정상 리뷰 5회 이상에서 사유를 남기는 강한 1회 예외 승인
/jhw:ship ...                 — deprecated; 같은 인자로 /jhw:pr 실행
```

`--review`/`--no-review`를 생략하면 저장소 설정을 따르며, 현재 설정처럼 `review.auto`와
`workflows.<name>.auto`가 모두 없으면 호환 기본값은 review-off다.
리뷰가 켜져 있으면 새 PR과 기존 PR의 추가 커밋 모두에서 자격을 충족한 Codex App에 기본으로 요청한다.
`--app-reviewers`로 발송할 App을 지정하고, 모든 App 요청을 생략하려면 `--app-reviewers none`을 쓴다.
`--reviewers`는 대기할 리뷰어를 지정한다.
Codex와 Gemini Code Assist App 요청은 `(repo, PR, reviewer)` 누적 원장을 PR 숨은 코멘트로 공유한다.
정상 terminal 리뷰 3회 뒤에는 현재 `head/base/diff`에 결합된 token이 필요하고, 5회부터는 token과 사유가
모두 필요하다. 일반적인 `다음`/`진행`은 승인으로 취급하지 않으며, P0/P1이 없고 P2/P3만 남으면 추가 리뷰보다
PR 진행을 기본 권고한다. provider 실패와 timeout은 정상 완료 횟수에서 분리해 보고한다.
review-on은 GitHub mutation 전에 관리 workflow의 active 상태·고정 파일 경로·Actions 표시 이름과 기본 브랜치 event 계약, 동일 저장소 App canary를 확인하고,
증명되지 않은 workflow/App은 `UNAVAILABLE`로 남겨 mention하지 않는다. Codex App canary가 bracketed/unbracketed
actor 중 정확히 하나를 증명하면 그 identity만 현재 리뷰 라운드에 고정한다. App canary의 quota·connector·review 불가
응답은 capability 증거로 인정하지 않으며, 정상 PR 댓글·inline·review·head-scoped clean reaction은 증거 표면에 포함한다.

리뷰 채널에서 `gemini`는 managed Gemini CLI workflow(`Gemini Auto PR Review`, `@gemini-cli /review`)이고,
`gemini-code-assist`는 별도의 Gemini Code Assist GitHub App(`gemini-code-assist[bot]`, `/gemini review`)이다.
Code Assist App은 `.gemini/config.yaml`의 `code_review.disable: false`와 manual-only 설정이 모두 명시되고
동일 저장소 canary도 유효할 때만 활성 후보가 된다. 현재는 `disable: true`라 요청·대기하지 않으며 unsolicited
App 출력도 managed `gemini` 결과를 대체하지 않는다. 기존 `gemini-assist` 입력은 App의 legacy alias로만 정규화된다.

Issue 리뷰 정책 예시:

```text
/jhw:issue <내용> --review --timeout 20 — 지원 확인 reviewer 요청·bounded wait
/jhw:issue <내용> --no-review           — review:skip 적용, mention 없음
/jhw:issue <내용>                       — 저장소 review.auto를 따름
```

현재처럼 전역 `review.auto`가 없으면 호환 기본값 `true`를 사용한다. Codex는 동일 저장소 Issue canary의 성공 응답 증거가 있어야 eligible이다.
Claude/Gemini Issue reviewer는 로컬 설정뿐 아니라 GitHub 기본 브랜치 workflow의 active 상태와 `issue_comment` event 계약도 확인한다.
Gemini Code Assist와 OpenCode는 standalone Issue에서 PR-only이므로 요청하거나 기다리지 않는다. Code Assist는 PR에서도 현재 정책상 비활성이다.
이 명령은 리뷰 결과를 받아도 Issue를 수정·닫기·삭제하거나 feedback을 자동 구현하지 않는다.

> deprecated alias(다음 메이저 릴리스에서 삭제): `/jhw:record`·`/jhw:note`·`/jhw:delete`→`/jhw:save`, `/jhw:search`·`/jhw:context`·`/jhw:history`→`/jhw:recall`, `/jhw:start`·`/jhw:close`→`/jhw:project`, `/jhw:ship`→`/jhw:pr`.

## Project Control Phase 1A

Phase 1A control plane은 이 저장소와 **별도 checkout**인 비공개 Registry, 개인 GitHub Project, build-server `jhw-control`을 사용한다. `task` Claim/worktree lifecycle, 제한된 portfolio 조회·단방향 export, live preflight, 중앙 authority guard를 제공한다.

경계는 의도적으로 단순하다.

- 사용자가 `/jhw:task`, `/jhw:portfolio`, 또는 `/jhw:project --trial`을 명시해야만 Project Control을 사용한다.
- 현재 요청과 현재 저장소 사실만 쓴다. 이전 세션, Notion, memory, recall/load/cclog, 광범위 Git history를 자동 주입하지 않는다.
- 일반 `/jhw:project`/`--start`/`--close`와 `/jhw:status`는 계속 기존 Notion workflow다. **원본은 나뉜다**: Notion은 프로젝트 진행·결정·성과·보고, Registry는 Task·Claim·Handoff, GitHub Issue는 할 일과 완료 조건이다. Registry로 원본을 옮기는 전환은 진행하지 않는다(2026-12-30 확정).
- 개인 Project는 fine-grained PAT로 제어할 수 없어 별도 short-lived classic Project token이 필요하다. `GH_PROJECT_TOKEN`은 정확히 `project` scope 하나만 허용한다. 분리된 `GH_REPO_TOKEN`은 Registry와 등록할 private source repository의 Issue/metadata 검증에 필요한 최소 repository 권한만 가진다. token을 재사용하거나 scope를 자동 확장하지 않는다.
- `JHW_REGISTRY_DIR`, Registry SSH remote/repository slug, `JHW_CONTROL_STATE_DIR`를 한 host identity로 고정한다. alternate checkout/symlink/state directory를 섞으면 전역 lock과 Registry identity가 깨지므로 허용하지 않는다.
- Project Record는 개인 비공개 GitHub Project의 canonical DraftIssue다. 제목과 `{id, objective, repositories}` 본문은 DraftIssue가, 다섯 운영 필드는 같은 Project item이 소유한다. Registry Issue와 node ID를 결합하지 않는다.
- `jhw-control preflight`는 committed authority/tool version, read-only Notion ancestry guard, exact credential scope, private Project/Registry repository, 고정 Project DraftIssue와 독립 Registry Issue fixture restore, unique matching SSH remote와 Git dry-run을 확인하는 운영 go/no-go다.
- Control의 Notion 검사는 host가 전달한 `NOTION_API_KEY`만 사용한다. 누락 시 `MISSING_CREDENTIAL`로 중단하며 MCP 싱글턴이나 `.env`로 폴백하지 않는다. 전용 클라이언트의 SDK 원문 로그는 출력하지 않고, 검사 실패는 `NOTION_GUARD_INDETERMINATE` 오류 JSON과 종료 코드 78로 전달한다. 전역 MCP 로깅과 host 런처의 엄격한 JSON 검증은 유지한다.
- build server에서 manual/on-demand로 실행한다. Phase 1A에는 GitHub Actions workflow/minutes 의존과 schedule이 없다.

구현된 public control command는 다음 13개뿐이다.

| 영역 | command |
|---|---|
| Repository | `repository register` |
| Task | `task start`, `task promote`, `task handoff`, `task status`, `task finish`, `task recover`, `task assert-owner` |
| Portfolio/Project | `portfolio status`, `portfolio export`, `project register`, `project update`, `preflight` |

`task start --task`는 같은 persistent Task를 명시적으로 재개하고 bounded latest Handoff만 반환한다. Handoff source revision은 Claim 시점에 고정된다. release 뒤 local cleanup은 `task recover --action cleanup`으로 exact Claim generation만 복구한다. `task assert-owner`는 raw Git을 통합 enforce하지 않는 advisory check라서 승인된 takeover와 race할 수 있다.

현재 checkout의 Task를 확인할 때는 지원되는 v5·v6·v7 allowlist의 `task status`에
current-context flags를 그대로 전달한다. 이 mode는 두 버전의 기존 command 집합 안에서
동작한다.
이 mode가 처음 추가된 v4 시점의 계약도 같다: host contract v4 remains unchanged because the existing `task status` allowlist already includes this command. 이후 launcher의 별도 기능 추가로 v5·v6·v7 계약에서도 이 명령을 유지한다.

```bash
REPOSITORY_PATH="$(git rev-parse --show-toplevel)" || exit $?
test -n "$REPOSITORY_PATH" || exit 1
"$HOME/.local/bin/jhw-control-host" task status \
  --resolve-from-checkout true --repo-path "$REPOSITORY_PATH" \
  --origin-adapter '<claude|codex|gemini|opencode>' --session '<session-id>'
```

current-context는 같은 repository의 active Claim 중 `session_id`·adapter·host로 선택된 집합과 checkout에 매핑된 집합의 **union**을 후보로 삼는다. 후보가 없으면 `match=none`, 하나면 `match=unique`이며 session과 worktree가 모두 맞을 때만 `owner=current`(하나만 맞으면 `mismatch`, legacy로 ownership을 검증할 수 없으면 `unverifiable`)다. 둘 이상이면 `match=ambiguous`와 `candidate_count`만 반환하고 Claim을 선택하지 않으며 후보 좌표도 노출하지 않는다. `none`/`unique`/`ambiguous` 모든 성공 output에는 `session_id`나 absolute/private path를 포함하지 않는다.

`/jhw:review --control`은 이 조회를 사용하는 opt-in proposal-only flow다. Notion 저장, Project Control Project, Project Control Task, GitHub Issue 승인은 각각 별도 slot이며 한 authority의 승인이 다른 authority로 전파되지 않는다.

기존 formal Task ID를 모르면 현재 checkout과 canonical Issue URL로 읽기 전용 recovery discovery를 실행한다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover \
  --action status \
  --resolve-from-checkout true \
  --repo-path <absolute-exact-checkout-root> \
  --issue-url https://github.com/<owner>/<repo>/issues/<number>
```

`state: inactive`이면 반환된 canonical `task_id`를 registration field 없이 `task start --task`에 사용한다. `handoff.available: false`는 exact latest Claim generation에 Handoff가 없다는 뜻이다. `state: active`이면 `task_id`, `claim_id`, `host`, `branch`, `worktree_ref`, `started_at` 여섯 Claim 좌표와 recovery observations만 표시하고 멈춘다. `session_end.status`는 `recorded | absent | ambiguous | unverified` 중 하나다. reader는 recovery가 먼저 관찰한 mapping/dirty/ahead와 journal 조회용 Git 재검사의 겹치는 필드가 그대로 일치할 때만 두 번째 snapshot을 사용한다. mapping 부재나 snapshot drift는 `unverified`다. `recorded`만 그 일관된 live Git 좌표와 정확히 일치하는 단일 정상 종료 증거이며 adapter와 시각만 추가로 보여준다. 나머지는 종료 여부를 증명하지 못한다. 어느 상태도 lifecycle authority가 아니며 `process_exists: false`나 SessionEnd 증거만으로 stale을 판정하거나 takeover하지 않는다. `TASK_CONTRACT_MISMATCH`와 `TASK_ALREADY_CLAIMED`도 formal registration을 반복하지 말고 이 status로 canonical Task/Claim을 확인하며, takeover·force-end는 계속 별도 실행 직전 승인이 필요하다.

승인된 takeover는 direct target mapping을 먼저 완전 검증한다. 다른 active mapping은 저장된 task/path/repository+branch 좌표가 충돌할 수 있을 때만 physical identity를 검사하므로, checkout이 이미 사라진 명백히 무관한 mapping은 takeover를 막지 않는다. 같은 Task, lexical/physical path alias, 같은 repository+branch, direct target 손상, removed checkout 재등장은 계속 fail-closed한다.

checkout·Issue를 사용한 recovery discovery는 fetch·index 갱신·host state 초기화·Pilot/Board
journal append 없이 latest released generation도 조회한다. `released.available: true`의
`repository_slug`, Registry/history/mapping/source/worktree 좌표는 증거를 만드는 frozen 값이며
삭제 허가가 아니다. `cleanup.target: matched`일 때만 별도의 private proof를 준비한다.

ancestor가 아닌 작업본은 명시적인 `--action cleanup --cleanup-proof <absolute-private-manifest.json>`
경로에서만 역사적 통합을 검증한다. 전체 linear suffix(최대 32)의 ordered/distinct ancestor 대응과
raw path·old/new blob·mode·type tuple이 exact여야 하며, 이후 source 변경·revert는 허용한다.
manifest·full bundle·ignored artifact 백업의 검증 FD와 부모 관계는 정상 제거와 checkout 부재
재개 모두 tombstone 게시까지 유지한다. backup은 source·worktree·common Git directory·managed
roots 밖이어야 한다. manifest·bundle은 `0600`, private backup parent는 `0700`이며 artifact는
선언된 일반 mode를 보존하고 setuid·setgid·sticky를 거부한다. 상태 temp write/fsync/close 뒤에도
backup과 정확한 pending state를 재확인해 drift가 있으면 게시를 중단한다. branch와 외부 backup은
보존하며 active successor·snapshot drift·불완전 backup은 거부한다. 실제 정리는 별도 승인 후
`jhw-control-host`로 실행한다. [Task 정리 절차](skills/claude/guides/task-recovery.md)의 exact generation 절차를 따른다.
같은 부모 FD는 공유하며 manifest의 4096개 입력 상한과 별개로 현재 FD 한도에 필요한 파일·부모·
임시 I/O 여유가 들어가는지 intent/Git 제거 전에 확인한다. 부족하면 `scope_unsupported`로
중단하며 OS 한도를 자동 변경하지 않는다. 검사는 동시 FD 사용에 대한 원자적 예약이 아니다.

Claim은 release됐지만 host mapping만 남고 checkout은 사라진 경우에도 파일을 직접 지우거나 Registry를 손편집하지 않는다. status/error가 반환한 exact 세 좌표를 사용하고, takeover와 별개의 실행 직전 사용자 승인을 받은 뒤에만 다음 복구를 실행한다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover \
  --action repair-mapping \
  --task <exact-task-id> \
  --expect <exact-released-claim-id> \
  --worktree-ref <exact-worktree-ref>
```

이 command는 host-global mutation lock 안에서 committed Task/Claim history와 mapping snapshot을 대조한다. active Claim이 없고 exact checkout도 없을 때만 compare-and-swap으로 mapping을 durable `removed` tombstone으로 바꾸며 Claim lifecycle은 수정하지 않는다. live/symlink/alias checkout, uncertain lifecycle, coordinate mismatch, concurrent mapping 변경은 `WORKTREE_MAPPING_REPAIR_UNSAFE`로 멈추고 bytes를 보존한다. 이미 같은 tombstone이면 성공하되 `mapping_changed: false`다.

active Claim에 host mapping이 아예 없으면 `finish`와 `takeover`는 `WORKTREE_NOT_MAPPED`로 거부되고, 그 Claim은 `recover --action force-end`로 끝낸다. Claim의 host가 이 호스트이고, 같은 Task의 `removed`가 아닌 다른 mapping과 Claim `worktree_ref` 자리의 checkout이 모두 없을 때만 Claim을 release하며 history에 `outcome: worktree_unmapped`를 남긴다. checkout도 없고 그 Claim의 session이 작업을 계속하려면 끝내지 않고 같은 session·adapter로 `task start --task`를 실행해 mapping과 checkout을 다시 만든다. 단, 폴더만 지워져 `git worktree list`에 그 경로가 남아 있으면 `task start`가 실패하고 그 뒤에는 `force-end`도 거부되므로, 옮겨진 checkout이 아님을 확인하고 `git worktree remove <그 경로>`로 그 등록을 먼저 지운다. checkout 기준 `task status`는 이런 Claim을 만나면 멈추고 `error.conflicting_claim`으로 그 Claim을 알려 준다.

정상 Claude/Codex 세션 종료의 `SessionEnd`는 최대 3초의 advisory evidence hook이다. exact active Claim과 그 worktree의 Git 좌표가 검증될 때만 bounded `session-ended` Git 좌표를 전용 파일 `guard-session-end.v1.jsonl`에 기록한다. 세션의 `cwd`는 조건이 아니며 기록하지도 않는다. 도구를 쓸 때마다 쌓이는 Guard 판정은 `guard-journal.jsonl`에 따로 남으며, 이 파일이 8 MiB에 닿으면 `guard-journal.<시각>-<uuid>.jsonl`로 이름을 바꿔 보관하고 새 파일에 이어 쓴다. 새 파일을 시작할 때 보관한 지 30일이 지난 보관본을 지운다. recovery reader는 secure state directory의 no-follow regular 전용 파일(`0600`, 단일 link, 최대 8 MiB/8192행/행당 8 KiB)을 descriptor-bound로 읽고 전체 schema와 read 전후 identity/size/time 안정성을 검증한다. exact Task/Claim 후보가 하나이고 현재 adapter/worktree/branch/HEAD/dirty/ahead/behind와 모두 같을 때만 `recorded`다. session ID, absolute path, transcript 내용은 저장·출력하지 않으며 Claim release·finish·force-end·takeover·mapping repair 권한이 없다. crash/kill이나 timeout이면 evidence가 없을 수 있으므로 다음 세션은 언제나 위 recovery status와 명시적 승인 절차로 복구한다.

종료 훅에 Control 좌표 환경변수가 하나도 전달되지 않으면 `$HOME/.config/jhw-control/control.env`의 기존 non-secret host 좌표를 읽는다(`HOME` 자체가 없으면 OS 사용자 홈 사용). 파일은 현재 사용자 소유의 단일 링크 regular file, 정확히 `0600`, 최대 16 KiB여야 하며 symlink·미등록/중복 key·credential key·셸 표현식은 거부한다. secure host의 11개 좌표가 모두 필요하고, 환경변수에 좌표가 하나라도 있으면 파일과 합치지 않고 환경변수만 검증한다. 파일 fallback은 종료 증거 기록에서 사용하지 않는 ambient `JHW_GUARD_MODE`·`JHW_GUARD_ALLOW_OBSERVE`를 전달받지 않는다. 이 fallback 자체는 `SessionEnd` 전용이며 Guard나 credential launcher를 활성화하지 않는다. Guard의 별도 host observe opt-in은 위 정책 절차를 따르고, 일반 CLI는 계속 env-only다. 설정이 없거나 안전하지 않으면 종료 증거를 남기지 않으며 공개 hook launcher는 중립 `{}`로 종료한다.

파일 fallback은 선택한 홈 디렉터리를 기준으로 `.config`와 `jhw-control`을 열린 부모 descriptor에 상대적으로 하나씩 검사한다. 두 상위 구성요소가 symlink이거나 디렉터리가 아니면 거부하고, 마지막 `control.env`도 no-follow로 연다. 성공·실패 모두 config 파일과 디렉터리 descriptor를 닫는다.

measurement journal은 authority가 아니다. 성공 output에 `journal_warning.code=JOURNAL_WRITE_FAILED`가 붙어도 command는 이미 성공했으므로 재시도하지 않는다. 실패 command도 원래 exit/error를 유지한다.

`COMMAND_FAILED`는 실패한 자식 process의 redacted 진단만 `error.detail`로 제공한다. 필드는 `command`, nullable `exit_code`, optional 최대 512 UTF-8 bytes의 `stderr_head`로 닫혀 있으며 args/stdout/raw cause와 일반 `ControlError` 메시지는 내보내지 않는다. 같은 detail은 measurement journal의 `error_detail`에 기록된다.

설정, 안전한 credential 주입, stable exit code, 세 번의 자연 Task cycle, 중단 기준은 [Phase 1A runbook](docs/project-control/phase1a-runbook.md)을 따른다. Registry로 전환하는 단계(Phase 1B)는 진행하지 않으며, 다시 검토하려면 새 결정과 별도 승인 계획이 필요하다.

## 업데이트

```bash
cd <canonical-trusted-runtime-checkout>
./install.sh --prepare
./install.sh --status
# maintenance 승인 뒤, 출력에서 보관한 exact release ID 사용
./install.sh --activate '<exact retained RELEASE_ID>'
```

다른 checkout에서 설치한 legacy wiring을 넘겨받을 때는 같은 maintenance window에서
`./install.sh --prepare` → `./install.sh --status`로 consumer 0·recovery 0 확인(legacy checkout의 consumer는 activate가 함께 검사) →
`./install.sh --activate '<RELEASE_ID>' --adopt-from '<legacy checkout 절대경로>'` 순서로 실행한다.

source checkout의 `npm run build`나 skill file 변경은 live runtime에 즉시 반영되지 않는다.
MCP와 skill은 activation이 선택한 immutable generation에서 함께 제공된다. 첫 live rollout의
재부팅 전 준비, 재부팅 후 ordinary SSH shell 활성화, 검증·복구 절차는
[Phase 1A runbook](docs/project-control/phase1a-runbook.md)의 Issue #153 절을 따른다.

### 배포 절차의 격리 시험

Linux에서 저장소 루트를 기준으로 실행한다.

```bash
bash scripts/test-deploy-window.sh
python3 scripts/test-deploy-window-sessions.py -v
```

두 시험은 MCP CI의 `server` 작업에서도 실행된다. 첫 시험은 배포 방식 선택, 호환 배포에서 끊긴 등록 기록의 격리, host wiring 전환의 설정 보존 판정, 실패 시 서비스 복원을 검사한다. 두 번째 시험은 임시 세션 디렉터리와 시험용 자식 프로세스로 PID 시작 시각 대조, 재조회한 owner, 열린 lease, 격리 후보 선정을 확인한다. 승인 후에는 런타임 등록에 쓰는 인덱스 잠금을 획득하고 디렉터리·lease의 식별 정보와 내용을 다시 확인한다. 사용 중이거나 바뀐 항목은 보존한다. 시험은 세션과 invocation의 실제 격리 이동, 승인 대기 중 항목 교체, lease 사용, manifest 생성, 인덱스 잠금 충돌을 임시 디렉터리에서 확인한다.

실제 설치기까지 검증하려면 빌드 서버에서 `bash scripts/test-deploy-candidate-integration.sh`를 실행한다. Docker 이미지 `jhw-notion-261-qa:node24`와 npm 레지스트리 접근이 필요하다. 시험은 `git archive HEAD`로 전달한 커밋을 사용하며 컨테이너 안에 임시 HOME, 배포 checkout, 로컬 bare origin을 만든다. 각 후보에 대해 운영 진입점의 `--to origin/main`을 실행하고 checkout 이동, prepare, 활성화 결과, 링크 및 최종 상태를 확인한다. 끊긴 등록 기록을 실제 설치기가 거부하고, 격리한 뒤에는 활성화하는지도 확인한다. 컨테이너에는 호스트의 Docker 소켓이나 운영 HOME을 마운트하지 않는다.

공용 wiring 전환은 활성 release의 source revision과 준비된 후보를 명시해 별도 검증한다. 운영
근거에는 아래처럼 `JHW_HOST_WIRING_INCLUDE_WORKTREE=0`과 두 release ID 및 전체 revision을
사용한다. 커밋 전 확인은 `JHW_HOST_WIRING_INCLUDE_WORKTREE=1`로 실행할 수 있지만
`worktree-preview` 결과는 운영 배포 근거가 아니다.

```bash
JHW_HOST_WIRING_ORIGIN_REVISION=<활성-release-sourceRevision> \
JHW_HOST_WIRING_CANDIDATE_REVISION=<후보-sourceRevision> \
JHW_HOST_WIRING_INCLUDE_WORKTREE=0 \
JHW_HOST_WIRING_SCENARIO=deployment-readiness \
JHW_HOST_WIRING_EXPECTED_ORIGIN_RELEASE=<활성-releaseId> \
JHW_HOST_WIRING_EXPECTED_CANDIDATE_RELEASE=<후보-releaseId> \
JHW_HOST_WIRING_ORIGIN_CONTRACT=6 \
JHW_HOST_WIRING_STATUS_CONTRACT=6 \
bash scripts/test-host-wiring-transition.sh
```

시험은 시작할 때 resolved origin·candidate commit, committed/worktree-preview/historical-measurement 구분, worktree patch
SHA-256과 두 host 계약 버전을 출력한다. prepare 뒤에는 `sourceRevision`과 `contentDigest`로
구성된 두 release ID를 출력하며, `sourceDigest`는 prepare 결과의 별도 필드다. clean mode는 원본
Git commit identity와 후보 커밋에서 추출한 검증기를 bundle에 보존하며 expected release ID가
다르거나 실행 중인 outer 스크립트가 후보 blob과 다르면 후보 status 전에 실패한다. 후보가 readiness
검증 계약을 제공하지 않으면 expected release ID를 지정한 운영 증거 실행은 거부된다. `deployment-readiness`는 명시한 임의의 출발·후보를 격리하되
지원 여부는 후보 runtime의 exact transition 검사로 판정한다. 모든 시험을 마친 뒤 committed 입력과
양쪽 expected release ID가 모두 일치한 경우에만 `DEPLOY_TRANSITION_VERIFIED`를 출력한다. preview나
검증 계약이 없는 과거 후보의 `historical-measurement`, expected ID가 없는 실행은
`deployment_verdict=not-issued`다. 이 좌표가 다른 통과 로그는 현재
배포 근거가 아니다.

`54b2253`에서 `68cd81d`를 거쳐 후보로 옮기는 두 단계 전환은 다음 명령으로 확인한다. 후보로 바로 가는
전환이 세션 종료 전에 거부되는지도 함께 본다.

```bash
JHW_HOST_WIRING_ORIGIN_REVISION=54b2253dfa54490d6af442f6253bac318a0c5943 \
JHW_HOST_WIRING_INCLUDE_WORKTREE=0 \
JHW_HOST_WIRING_SCENARIO=issue-307-two-step \
JHW_HOST_WIRING_ORIGIN_CONTRACT=5 \
JHW_HOST_WIRING_STATUS_CONTRACT=6 \
bash scripts/test-host-wiring-transition.sh
```

이 실제 전환 시험은 CI에 넣지 않는다. 빌드 서버의 Docker 이미지 `jhw-notion-261-qa:node24`가 필요한데
이미지를 만드는 파일이 저장소에 없고, 시나리오 하나에 3~7분이 걸린다. 배포 스크립트나 wiring 전환을
바꾸면 빌드 서버에서 실행하고 후보 커밋, 결과, 걸린 시간을 해당 PR에 남긴다.
[이슈 #307](https://github.com/jhw7500/jhw-notion/issues/307)에 2026-12-24 실행 기록이 있다.

비루트 컨테이너의 공용 readiness 경로는 후보 status가 반환한 compatible 또는 stopped 방식으로
설치된 driver를 실행하고 HOME 설정·제어 훅·명령 링크, 활성 release ID와 복구 대기 0건을 확인한다.
host wiring 전환일 때는 여기에 훼손된 제어 훅의 세션 종료 전 거부, 비기본·기본 설정 보존, 검증
실패 원복과 pointer 중단 뒤 복구 대기 검사를 추가한다. exact wiring 전환과 미등록 변경 거부는
`test-runtime-coexist.mjs`에도 있어 PR과 main의 MCP CI에서 자동으로 실행된다.

### 독립 작업 트리에서 타입 검사 재현

리뷰 대상 커밋의 저장소 루트에서 아래 블록을 실행한다. 빌드 서버의 npm 캐시에 잠금 파일의 패키지가 있어야 한다. 임시 디렉터리에 커밋된 소스와 의존성을 준비하므로 리뷰 작업 트리에 `node_modules`를 만들지 않는다.

```bash
(
  set -euo pipefail
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  git archive HEAD mcp-server | tar -x -C "$scratch"
  cd "$scratch/mcp-server"
  npm ci --offline --ignore-scripts --no-audit --no-fund
  npm run typecheck
)
```

## 현재 Notion DB 스키마

현재 live DB 프로퍼티는 한글 라벨이 아니라 **영문 key** 기준이다. 문서보다 실제 코드를 우선 보면 된다.

- `decisionLog`: `title`, `status`, `rationale`, `alternatives`, `area`, `project`, `date`
- `projects`: `title`, `status`, `repo`, `tech_stack`, `description`, `start_date`, `end_date`
- `preferences`: `title`, `category`, `content`, `tools`, `priority`

## 구조

```
jhw-notion/
|-- mcp-server/          # TypeScript MCP 서버 (Notion API 직접 호출)
|   |-- src/tools/       # 16개 MCP 도구 핸들러 등록
|   `-- dist/            # 빌드 결과
|-- skills/claude/       # 공유 TUI 스킬 정본 (Project Control 명시적 진입점 포함)
|-- install.sh           # staged 설치/활성화/제거 dispatcher
`-- DESIGN.md            # 설계 문서
```

`PLAN.md`는 초기 구현 계획의 **원본 snapshot**이다. live 기준은 `README.md`, `DESIGN.md`, runbook, 그리고 실제 코드다.
