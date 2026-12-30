// Claude Code는 readOnlyHint가 없는 도구를 한 번에 하나씩만 실행한다.
// Notion에 쓰지 않는 도구에만 붙여 함께 실행되게 한다 (#414).
export const READ_ONLY = { readOnlyHint: true } as const;
