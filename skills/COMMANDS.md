<!-- /jhw:* 명령(skills/claude/*.md)의 공개 인벤토리. skills/claude/ 디렉터리는 통째로 명령으로 배포되므로
     이 파일은 그 밖에 둔다. skills/claude/guides/의 파일은 명령이 아니라 pr·task 본문이 단계별로 읽게 하는 안내다.
     pr·issue·commit 계약 테스트가 표의 행을 검사한다. -->

# skills/claude 명령 인벤토리

## Purpose
AI TUI에서 `/jhw:*` 접두사로 호출되는 스킬. 각 스킬은 사용자 의도를 해석하여 적절한 MCP 도구(`jhw_*`)를 호출하는 워크플로우를 정의한다. Claude Code, Gemini CLI, OpenCode에서 심링크로 공유된다.

## 핵심 스킬 (10개)

| File | Description |
|------|-------------|
| `save.md` | Notion 통합 저장 — record/note/delete 흡수, DB 자동 판별 |
| `project.md` | 프로젝트 라이프사이클 — start/close 통합 (`--start`/`--close`) |
| `recall.md` | 통합 회상 — search/context/history 통합 (모드 자동 판별) |
| `review.md` | 세션 마무리 시 저장 후보 정리 + 저장가치 평가(상/중/하) + 승인 저장 · `--match` 시 저장 전 기존 Notion 대조(중복 skip / 보강 append, verdict 파이프라인은 `match.md` 재사용) |
| `compact.md` | 저장된 레코드 사후 정리 — 합치기(N→1) + 긴 본문 요약 + 저장가치 평가(상/중/하, 하=폐기 옵트인) (파괴적, 승인 필수) |
| `match.md` | 신규 내용·키워드를 기존 Notion과 대조 — 4-tier verdict(NEW/SIMILAR/AUGMENT/DUPLICATE) 후 신규 저장·기존 append·skip 처리 |
| `report.md` | 일/주/월 업무 보고서 — preview(미리보기) → export(redmine/markdown/json, 선택적 KB/decisionLog 저장). 백엔드 `jhw_report_preview`/`jhw_report_export` |
| `status.md` | 워크스페이스 현황 대시보드 |
| `import.md` | Notion 검색 결과 → 현재 프로젝트 memory 폴더로 불러오기 |
| `cclog.md` | Claude Code 세션 대화 기록 조회 (Notion이 아닌 CC JSONL) |

## Deprecated alias (다음 메이저 릴리스에서 삭제)

| File | Replacement |
|------|-------------|
| `record.md` | `/jhw:save` |
| `note.md` | `/jhw:save` (knowledgeBase 자동 라우팅) |
| `delete.md` | `/jhw:save --delete <id>` |
| `search.md` | `/jhw:recall <키워드>` |
| `context.md` | `/jhw:recall <프로젝트명>` |
| `history.md` | `/jhw:recall <프로젝트명> --history` |
| `start.md` | `/jhw:project --start <name>` |
| `close.md` | `/jhw:project --close [name]` |
| `ship.md` | deprecated → `/jhw:pr` (인자를 그대로 전달) |

## For AI Agents

### Working In This Directory
- 각 파일은 YAML frontmatter (`description` + 선택적 `argument-hint`) + 마크다운 본문 형식.
- 스킬은 MCP 도구를 호출하는 워크플로우 지시서. 실제 로직은 `mcp-server/src/tools/`에 있음.
- 저장 전 반드시 사용자 승인을 받는 패턴이 공통 (1회만, 이후 한 흐름).
- `notion-create-pages` 직접 호출 시 date 프로퍼티는 expanded 키 사용: `"date:date:start":"YYYY-MM-DD"`.
- project 필드는 schema-driven으로 **relation** 처리 (P0-1 정합성 정리). `mcp-server/src/notion/resolve-project.ts` 참조.

### Common Patterns
- 통합 스킬 (save/project/recall): 모드/플래그 자동 판별 → MCP 호출.
- 조회 전용 (recall, status, import, cclog, history alias): 결과 정리 표시.
- 쓰기 (save, project, review): 미리보기 → 승인 → 저장 → URL 반환.

## Dependencies

### Internal
- `mcp-server/src/tools/` — 각 스킬이 대응하는 MCP 도구 호출
- `mcp-server/src/notion/resolve-project.ts` — 공통 project resolver (P0-1)
- `mcp-server/src/schema.ts` — DB 메타데이터 (P0-1)

<!-- MANUAL: -->

## Custom Skills (Manual — 자동 재생성 대상 아님)

위 자동 생성 목록 외에 수동으로 추가된 스킬. `jhw-notion` MCP 서버가 `AGENTS.md`를 재생성해도 이 섹션은 보존된다.

| File | Description |
|------|-------------|
| `import.md` | Notion 검색 결과를 현재 프로젝트 `~/.claude/projects/<slug>/memory/` 폴더로 불러와 로컬 참조 파일로 저장. 다중 키워드 병렬 검색 + 승인 + 연속 실행 지원. |
| `cclog.md` | Claude Code 세션 JSONL을 시간순으로 조회 (도구 호출 포함 옵션). 대상이 Notion이 아니므로 recall에 흡수하지 않고 별도 유지. |
| `load.md` | 세션·노션·깃 작업내역을 cwd 공통 축으로 시간순 타임라인 머지 (조회 전용). `--source`/`--last`/`--since`/`--tools`/`--author` 옵션. 세션 백엔드는 cclog와 동일 slug, 노션은 `jhw_history_by_id`. |
| `pr.md` | canonical PR lifecycle. `--review|--no-review` 정책, head-scoped App/워크플로우 리뷰, CI·타겟·현재-head·mergeability 게이트와 `--merge`/`--target`/`--auto-fix`/`--base`/`--reviewers`/`--app-reviewers`/`--timeout`/`--max-rounds`/`--block-on` 옵션. |
| `issue.md` | 좁은 GitHub Issue 생성. `--review|--no-review` 정책, 지원 증명 reviewer mention, bounded wait·요약과 `--timeout` 옵션. feedback으로 Issue를 수정·닫기·구현하지 않음. |
| `commit.md` | Change Evidence Contract v1 커밋 작성. 직접 커밋과 PR용 커밋에 같은 필드·실제 검증·확인된 Issue/PR 참조 적용. |

### Patterns
- 불러오기 (`import`): Notion 검색 → 후보 제시 → 승인 → fetch → 로컬 memory 파일 저장 + `MEMORY.md` 인덱스 갱신.
- 세션 조회 (`cclog`): JSONL 파싱 → 시간순 메시지/도구 호출 출력. `--last N` / `--tools` 플래그.
- 통합 조회 (`load`): 세션+깃 로컬 머지 → 노션 `jhw_history_by_id` 이벤트 인터리브 → 단일 타임라인. 조회 전용.
- PR 라이프사이클 (`pr`): PR 생성/감지 → review policy reconcile → head-scoped 리뷰 요청·폴링 → CI/리뷰/타겟/head/mergeability 게이트 → 조건부 머지. 조회가 아닌 쓰기(머지)이므로 자기승인 금지·재리뷰 필수.
- Issue 생성 (`issue`): content/mode 검증 → reviewer capability preflight → 생성·라벨 read-back → reviewer별 actor-owned mention → bounded wait·보존형 요약. assignee/milestone/project/bulk edit와 피드백 자동 구현은 지원하지 않음.
- 커밋 작성 (`commit`): staged diff와 실제 검증 결과 확인 → 결과 중심 제목과 v1 필드 작성 → 확인된 Issue/PR 참조 → 직접 커밋 또는 PR 진행. 새 스킬은 Codex 링크 topology 변경을 수반함.
