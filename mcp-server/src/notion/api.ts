// Notion API 안정성 레이어 (P0-2 + p1-3c).
// withRetry: 429/5xx/네트워크 일시 장애 → exponential backoff + jitter.
// withTimeout: 도구별 timeout (search 짧게, report/context 길게).
// RateLimiter: Notion 권장 평균 3 req/s 부근 동시성 제어.
// NotionError: 표준화된 에러 — operation/status/requestId/retryable/cause 보존.
// queryDataSource (p1-3c): v5 dataSources.query wrapper — getDataSourceId 매핑 +
//   isFullPage 필터링 + request_status.incomplete warning 캡슐화.

import type {
  AppendBlockChildrenParameters,
  Client,
  CreatePageParameters,
  CreatePageResponse,
  PageObjectResponse,
  PartialPageObjectResponse,
  DataSourceObjectResponse,
  PartialDataSourceObjectResponse,
} from "@notionhq/client";
import { getDataSourceId } from "../schema.js";
import type { DatabaseName } from "../config.js";
import { jsonByteLength, MAX_BLOCK_ELEMENTS_PER_REQUEST, MAX_ITEMS_PER_ARRAY, MAX_REQUEST_BYTES } from "./request-limits.js";

export interface NotionErrorPayload {
  tool?: string;
  operation?: string;
  retryable: boolean;
  cause?: unknown;
  status?: number;
  requestId?: string;
}

export class NotionError extends Error {
  readonly tool?: string;
  readonly operation?: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly requestId?: string;
  // override Error.cause를 안전하게 캐스트
  readonly _cause?: unknown;

  constructor(message: string, payload: NotionErrorPayload) {
    super(message);
    this.name = "NotionError";
    this.tool = payload.tool;
    this.operation = payload.operation;
    this.retryable = payload.retryable;
    this._cause = payload.cause;
    this.status = payload.status;
    this.requestId = payload.requestId;
  }

  toJSON() {
    return {
      name: this.name,
      message: this.message,
      tool: this.tool,
      operation: this.operation,
      retryable: this.retryable,
      status: this.status,
      requestId: this.requestId,
    };
  }
}

const DEFAULT_RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
]);

export function isRetryable(err: any): boolean {
  if (!err) return false;
  const status: unknown = err.status ?? err.statusCode;
  if (typeof status === "number" && DEFAULT_RETRY_STATUSES.has(status)) return true;
  if (typeof err.code === "string" && RETRYABLE_NETWORK_CODES.has(err.code)) return true;
  return false;
}

function readRetryAfterMs(err: any): number | null {
  const headers = err?.headers ?? err?.response?.headers;
  if (!headers) return null;
  const raw =
    typeof headers.get === "function"
      ? headers.get("retry-after")
      : headers["retry-after"] ?? headers["Retry-After"];
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  return null;
}

export interface RetryOptions {
  /** 첫 시도 포함 최대 시도 횟수 (default 4) */
  attempts?: number;
  /** 기본 지연 ms (default 250) */
  baseDelayMs?: number;
  /** 최대 지연 ms (default 8000) */
  maxDelayMs?: number;
  /** 에러 컨텍스트용 라벨 */
  operation?: string;
  /** 테스트용 sleep 주입 */
  sleep?: (ms: number) => Promise<void>;
  /** 테스트용 RNG 주입 (0..1) */
  rng?: () => number;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {}
): Promise<T> {
  const attempts = opts.attempts ?? 4;
  const base = opts.baseDelayMs ?? 250;
  const max = opts.maxDelayMs ?? 8000;
  const sleep =
    opts.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const rng = opts.rng ?? Math.random;

  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err: any) {
      const retryable = isRetryable(err);
      if (i >= attempts || !retryable) {
        throw new NotionError(err?.message ?? "Notion API call failed", {
          operation: opts.operation,
          retryable,
          cause: err,
          status: err?.status,
          requestId: err?.headers?.["x-request-id"] ?? err?.requestId,
        });
      }
      // exponential backoff + jitter
      const expo = Math.min(max, base * 2 ** (i - 1));
      const jittered = expo / 2 + rng() * (expo / 2);
      const wait = readRetryAfterMs(err) ?? jittered;
      await sleep(wait);
    }
  }
  // unreachable
  throw new NotionError("withRetry exhausted attempts", {
    operation: opts.operation,
    retryable: false,
  });
}

export async function withTimeout<T>(
  fn: () => Promise<T>,
  ms: number,
  operation?: string
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      reject(
        new NotionError(
          `Operation '${operation ?? "unknown"}' timed out after ${ms}ms`,
          { operation, retryable: true }
        )
      );
    }, ms);
    fn().then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

/**
 * 단순 token-less FIFO 동시성 제한.
 * Notion 권장은 평균 3 req/s 수준이므로 concurrency=3을 기본으로 둔다.
 */
export class RateLimiter {
  private queue: Array<() => void> = [];
  private active = 0;
  constructor(private readonly concurrency: number = 3) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export const defaultRateLimiter = new RateLimiter(3);

/** retry + rate limit 조합 헬퍼. timeout은 caller가 외부에서 감싼다. */
export async function callNotion<T>(
  fn: () => Promise<T>,
  opts: RetryOptions & { limiter?: RateLimiter } = {}
): Promise<T> {
  const limiter = opts.limiter ?? defaultRateLimiter;
  return limiter.run(() => withRetry(fn, opts));
}

const EMPTY_APPEND_BODY_BYTES = jsonByteLength({ children: [] });

function pageChildBatchEnd(
  children: AppendBlockChildrenParameters["children"],
  offset: number,
  emptyBodyBytes: number,
): number {
  let bytes = emptyBodyBytes;
  let elements = 0;
  let end = offset;
  for (; end < children.length && end - offset < MAX_ITEMS_PER_ARRAY; end++) {
    const child = children[end];
    const childElements = "table" in child ? 1 + (child.table.children?.length ?? 0) : 1;
    const childBytes = jsonByteLength(child) + (end === offset ? 0 : 1);
    if (elements + childElements > MAX_BLOCK_ELEMENTS_PER_REQUEST || bytes + childBytes > MAX_REQUEST_BYTES) break;
    elements += childElements;
    bytes += childBytes;
  }
  return end;
}

export async function appendPageChildren(
  notion: Client,
  pageId: string,
  children: AppendBlockChildrenParameters["children"],
  operation: string,
  { checkPayloadLimits = false }: { checkPayloadLimits?: boolean } = {},
): Promise<{ appendedBlocks: number; batches: number }> {
  let batches = 0;
  for (let offset = 0; offset < children.length;) {
    const end = checkPayloadLimits
      ? pageChildBatchEnd(children, offset, EMPTY_APPEND_BODY_BYTES)
      : Math.min(offset + MAX_ITEMS_PER_ARRAY, children.length);
    const batch = children.slice(offset, end);
    try {
      if (batch.length === 0) throw new Error("단일 Notion 블록이 요청 크기 제한을 초과했습니다.");
      await callNotion(
        () => notion.blocks.children.append({ block_id: pageId, children: batch }),
        // 응답이 유실되면 원격 적용 여부를 알 수 없어 중복 추가를 피한다.
        { operation, attempts: 1 },
      );
    } catch (error) {
      if (offset === 0) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Notion append가 ${offset}개 블록 후 부분 실패했습니다. ` +
          `이미 추가된 블록이 있으므로 동일 요청을 자동 재시도하지 마세요. 원인: ${reason}`,
        { cause: error },
      );
    }
    offset = end;
    batches++;
  }
  return { appendedBlocks: children.length, batches };
}

export async function createPageWithChildren(
  notion: Client,
  params: CreatePageParameters,
  operation: string,
) {
  const children = params.children ?? [];
  const initialChildCount = pageChildBatchEnd(children, 0, jsonByteLength({ ...params, children: [] }));
  const needsAppend = initialChildCount < children.length;
  const createParams = needsAppend
    ? { ...params, children: children.slice(0, initialChildCount) }
    : params;
  let page: CreatePageResponse;
  try {
    page = await callNotion(() => notion.pages.create(createParams), { operation, attempts: 1 });
  } catch (error) {
    if (!(error instanceof NotionError)) throw error;
    const { status, requestId } = error;
    if (status !== undefined && status !== 408 && status < 500) throw error;
    throw new NotionError(
      "Notion 페이지 생성 결과를 확인하지 못했습니다. " +
        "페이지 생성 여부를 확인하기 전에 같은 저장 요청을 다시 보내지 마세요. " +
        `원인: ${error.message}`,
      { operation, status, requestId, retryable: false, cause: error },
    );
  }
  if (!needsAppend) return page;
  try {
    await appendPageChildren(notion, page.id, children.slice(initialChildCount), operation + ".append", {
      checkPayloadLimits: true,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Notion 페이지 ${page.id}는 생성됐지만 나머지 본문의 저장 결과를 확인하지 못했습니다. ` +
        `페이지가 중복되지 않도록 같은 저장 요청을 다시 보내지 마세요. 원인: ${reason}`,
      { cause: error },
    );
  }
  return page;
}

// =====================================================================
// p1-3c: dataSources.query wrapper
// Design Ref: §4.1 — queryDataSource(notion, db, params, meta)
// Plan SC: FR-01..06 (SDK 업그레이드 + 호출 마이그레이션 + incomplete warning)
// =====================================================================

/** Notion v5 dataSources.query body parameters (path는 wrapper가 채움) */
export interface QueryDataSourceParams {
  filter?: unknown;
  sorts?: unknown[];
  page_size?: number;
  start_cursor?: string;
  /** v5 신규 — 본 사이클은 기본값(page+data_source 혼합) 사용 */
  result_type?: "page" | "data_source";
}

export interface QueryDataSourceMeta {
  /** 로그/에러 컨텍스트용 식별자 (예: "history.decisions.query") */
  operation: string;
  /** withRetry 시도 횟수 (default 4) */
  attempts?: number;
  /** RateLimiter 주입 (테스트용) */
  limiter?: RateLimiter;
  /**
   * p1-3d: true 면 next_cursor 자동 루프 (max 50 pages = 5000건).
   * 의도적 N건 cap 호출(history/context/status 등)은 미지정.
   * 보고서 같은 "N건 모두 필요" 케이스(report/query.ts)만 활성화.
   */
  paginate?: boolean;
}

/**
 * paginate 안전장치 — 무한 루프 차단 + 데이터 폭주 방지.
 * 본 프로젝트 데이터 규모(~50건/DB)에 5000건은 충분.
 */
const MAX_PAGES = 50;

/** v5 응답의 한 result item — 4가지 union (Page / DataSource × Full / Partial) */
export type QueryDataSourceItem =
  | PageObjectResponse
  | PartialPageObjectResponse
  | DataSourceObjectResponse
  | PartialDataSourceObjectResponse;

export interface QueryDataSourceResult {
  /** v5 응답 results 그대로 (union — 호출처에서 properties 접근 시 type cast) */
  results: QueryDataSourceItem[];
  /** v5 응답의 next_cursor 그대로 노출 (cursor pagination 도입 시 사용) */
  nextCursor: string | null;
  /** v5 request_status.type === "incomplete" 일 때 true */
  incomplete: boolean;
}

/**
 * v5 `notion.dataSources.query` 호출 wrapper.
 *
 * - `getDataSourceId(db)` 자동 매핑 (p1-3b 자산)
 * - `callNotion` 안정성 레이어 자동 적용 (retry/rate-limit/NotionError)
 * - `request_status.incomplete` 감지 시 `console.warn` 1줄
 * - `isFullPage` 필터링으로 `PageObjectResponse[]` 정규화
 *
 * 사용 예:
 * ```ts
 *   const { results } = await queryDataSource(
 *     notion, "decisionLog",
 *     { filter, sorts: [{ property: "date", direction: "ascending" }], page_size: 100 },
 *     { operation: "history.decisions.query" },
 *   );
 *   for (const page of results) {
 *     // page is PageObjectResponse — page.properties[...] 안전
 *   }
 * ```
 */
export async function queryDataSource(
  notion: Client,
  db: DatabaseName,
  params: QueryDataSourceParams,
  meta: QueryDataSourceMeta
): Promise<QueryDataSourceResult> {
  const dataSourceId = getDataSourceId(db);
  // Notion SDK 타입은 매우 엄격한 union — wrapper 안에서만 unknown으로 우회.
  const baseArgs = {
    data_source_id: dataSourceId,
    ...params,
  };

  const allResults: QueryDataSourceItem[] = [];
  let currentCursor: string | undefined = params.start_cursor;
  let lastNextCursor: string | null = null;
  let lastIncomplete = false;
  let pageCount = 0;

  // p1-3d: paginate 미지정(또는 false) 시 1회 호출 (기존 동작 유지).
  // paginate=true 면 next_cursor null 또는 MAX_PAGES 도달까지 자동 루프.
  while (true) {
    pageCount++;
    const requestArgs = {
      ...baseArgs,
      ...(currentCursor !== undefined ? { start_cursor: currentCursor } : {}),
    } as Parameters<Client["dataSources"]["query"]>[0];

    const res = await callNotion(() => notion.dataSources.query(requestArgs), {
      operation: meta.operation,
      attempts: meta.attempts,
      limiter: meta.limiter,
    });

    allResults.push(...res.results);
    lastNextCursor = res.next_cursor;

    // v5 incomplete 감지 — paginate=true 시에도 매 페이지에서 alert.
    const requestStatus = (res as { request_status?: { type?: string; incomplete_reason?: string } })
      .request_status;
    const pageIncomplete = requestStatus?.type === "incomplete";
    if (pageIncomplete) {
      lastIncomplete = true;
      // eslint-disable-next-line no-console
      console.warn(
        `[notion.queryDataSource] ${meta.operation} incomplete:`,
        requestStatus?.incomplete_reason ?? "unknown"
      );
    }

    // paginate 미활성: 1회 호출로 종료
    if (!meta.paginate) break;
    // 모든 페이지 소진
    if (!lastNextCursor) break;
    // 안전장치: MAX_PAGES 도달 — warning 후 종료 (lastNextCursor 보존하여 호출처가 인지 가능)
    if (pageCount >= MAX_PAGES) {
      // eslint-disable-next-line no-console
      console.warn(
        `[notion.queryDataSource] ${meta.operation} MAX_PAGES (${MAX_PAGES}) reached at page ${pageCount}, returning partial results.`
      );
      break;
    }
    currentCursor = lastNextCursor;
  }

  return {
    results: allResults,
    nextCursor: lastNextCursor,
    incomplete: lastIncomplete,
  };
}

// =====================================================================
// 옵션 B: multi_select 옵션 자동 등록 (opt-in --force-tag / allowNewTags)
// 분석문서: docs/03-analysis/multi-select-tag-autocreate.analysis.md §3 옵션 B
// =====================================================================

interface MultiSelectOption {
  id?: string;
  name: string;
  color?: string;
}

// 옵션 쓰기 직렬화 — retrieve→merge→update는 read-modify-write라 동시 호출 시 lost-update.
// 프로세스 내 단일 chain으로 순차 실행하여 각 호출이 직전 추가분을 본다.
// (크로스-프로세스 동시성은 범위 밖 — jhw-notion은 세션당 단일 MCP 프로세스)
let optionWriteChain: Promise<unknown> = Promise.resolve();
function serializeOptionWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = optionWriteChain.then(fn, fn);
  optionWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * 미등록 multi_select 옵션을 data source 스키마에 등록(append)한다 (v5 SDK).
 * - retrieve→merge→update를 `serializeOptionWrite`로 직렬화하여 lost-update 방지.
 * - 기존 옵션은 `id`(+color) 보존하여 재전송 — 빠뜨리면 delete-recreate(새 id churn) 발생.
 * - `names` 중 기존 옵션과 대소문자/공백 정규화로 중복되는 값은 dedup.
 * @returns `{ canonical, added }` — canonical: 입력 전체를 기존 대소문자로 보정한 이름,
 *          added: 이번에 data source에 **새로 등록된** 이름만(경고 카운트용 — canonicalize는 제외).
 */
export async function appendMultiSelectOptions(
  notion: Client,
  db: DatabaseName,
  field: string,
  names: string[]
): Promise<{ canonical: string[]; added: string[] }> {
  const dataSourceId = getDataSourceId(db);
  return serializeOptionWrite(async () => {
    const ds = await callNotion(
      () =>
        notion.dataSources.retrieve({
          data_source_id: dataSourceId,
        } as Parameters<Client["dataSources"]["retrieve"]>[0]),
      { operation: `vocab.append.retrieve.${db}.${field}` }
    );
    const prop = (ds as { properties?: Record<string, any> }).properties?.[field];
    if (!prop || prop.type !== "multi_select") {
      throw new Error(`[${db}.${field}] multi_select 필드가 아니라 옵션 등록 불가`);
    }
    const existing: MultiSelectOption[] = prop.multi_select?.options ?? [];
    // 입력 → canonical 옵션명 매핑: 기존 옵션은 대소문자 보존, 신규는 trim한 입력.
    // 대소문자만 다른 입력(imx93 vs iMX93)이 새 중복 옵션을 만들지 않도록 canonical을 반환한다.
    const canonByKey = new Map<string, string>();
    for (const o of existing) canonByKey.set(o.name.trim().toLowerCase(), o.name);

    const toAdd: string[] = [];
    for (const raw of names) {
      const t = raw.trim();
      const key = t.toLowerCase();
      if (!t || canonByKey.has(key)) continue;
      canonByKey.set(key, t); // 신규 등록명을 canonical로
      toAdd.push(t);
    }
    const canonical = names.map(
      (raw) => canonByKey.get(raw.trim().toLowerCase()) ?? raw.trim()
    );
    if (toAdd.length === 0) return { canonical, added: [] }; // 신규 없음 — canonical만

    const options: MultiSelectOption[] = [
      // 기존: id(+color) 보존 재전송 → delete-recreate 방지
      ...existing.map((o) => ({
        ...(o.id ? { id: o.id } : {}),
        name: o.name,
        ...(o.color ? { color: o.color } : {}),
      })),
      // 신규: name만 (Notion이 id·color 부여)
      ...toAdd.map((name) => ({ name })),
    ];

    await callNotion(
      () =>
        notion.dataSources.update({
          data_source_id: dataSourceId,
          properties: { [field]: { multi_select: { options } } },
        } as Parameters<Client["dataSources"]["update"]>[0]),
      { operation: `vocab.append.update.${db}.${field}` }
    );
    return { canonical, added: toAdd };
  });
}
