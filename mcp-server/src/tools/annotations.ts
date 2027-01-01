// Claude Code는 readOnlyHint가 없는 도구를 한 번에 하나씩만 실행한다.
// Notion에 쓰지 않는 도구에만 붙여 함께 실행되게 한다 (#414).
export const READ_ONLY = { readOnlyHint: true } as const;

// zod 4는 모르는 필드를 버리는 객체의 규격에서 additionalProperties를 뺀다. 배포는 기존 도구의 규격이
// 달라지면 거부하므로(runtime-deploy.mjs의 mcpContract) 표시를 남긴다. 모르는 필드는 전처럼 오류 없이 버린다 (#432).
export const CLOSED_INPUT = { additionalProperties: false } as const;
