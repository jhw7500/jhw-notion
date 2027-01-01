import { z } from "zod/v3";

import {
  GuardCommonEventSchema,
  GuardPromptSourceSchema,
  type GuardCommonEvent,
} from "./guard-protocol.js";
import type { GuardSideEventResult } from "./guard-service.js";
import type { GuardDecision } from "./schemas.js";

export const HookEventNameSchema = z.enum(["UserPromptSubmit", "PreToolUse", "PostToolUse", "SessionEnd"]);
export type HookEventName = z.infer<typeof HookEventNameSchema>;

const coordinate = (maximumBytes: number) => z.string()
  .min(1)
  .max(maximumBytes)
  .regex(/^[^\u0000-\u001f\u007f]+$/u)
  .refine((value) => Buffer.byteLength(value, "utf8") <= maximumBytes);
const cwd = coordinate(4_096);
const prompt = z.string()
  .min(1)
  .max(64 * 1024)
  .refine((value) => Buffer.byteLength(value, "utf8") <= 64 * 1024);
const toolInput = z.record(z.unknown());
const requiredNativeJson = z.unknown().refine((value) => value !== undefined, "Required");
const transcriptPath = coordinate(4_096);
const nullableTranscriptPath = transcriptPath.nullable();
const claudePermissionMode = z.enum([
  "default",
  "plan",
  "acceptEdits",
  "auto",
  "dontAsk",
  "bypassPermissions",
]);
const claudeEffort = z.object({
  level: z.enum(["low", "medium", "high", "xhigh", "max"]),
}).strict().optional();
const codexPermissionMode = z.enum([
  "default",
  "acceptEdits",
  "plan",
  "dontAsk",
  "bypassPermissions",
]);
const documentedAgentMetadata = {
  agent_id: coordinate(255).optional(),
  agent_type: coordinate(255).optional(),
};
// Claude Code 2.1.322 builds every hook input from one common base, so these
// optional fields can reach all four events (a recorded SessionEnd carries
// prompt_id). None of them is copied into Guard authority coordinates.
const claudeCommonMetadata = {
  ...documentedAgentMetadata,
  prompt_id: coordinate(255).optional(),
  permission_mode: claudePermissionMode.optional(),
  effort: claudeEffort,
  scratchpad_dir: coordinate(4_096).optional(),
};
// Claude Code 2.1.322 names the serving MCP server on tool events for mcp__*
// tools. Its source is documented as an open set.
const claudeMcpServer = z.object({
  name: coordinate(255),
  source: coordinate(64),
}).strict().optional();

// Observed on both sides of a Claude Code 2.1.346 tool call.
const claudeToolModelMetadata = {
  model: coordinate(255).optional(),
  context_window: z.object({
    context_window_size: z.number().int().positive().safe(),
  }).strict().optional(),
};

// Claude Code 2.1.348 and later list the images and documents sent with a
// prompt. Their metadata is checked but never copied into the Guard event.
const claudePromptAttachments = z.array(z.object({
  type: z.enum(["image", "document"]),
  media_type: coordinate(255).optional(),
  file_path: coordinate(4_096).optional(),
}).strict()).optional();

// Unknown fields are judged in parseNative, not here: these schemas stay strict so
// that every one of them is noticed.
//
// Keep the two native schema sets distinct. Task 2 can refine one adapter from
// recorded fixtures without silently widening the other adapter's parser.
// Claude Code 2.1.246 documents these optional common hook fields. Agent
// metadata is accepted but never copied into Guard authority coordinates.
const ClaudeUserPromptSubmitSchema = z.object({
  session_id: coordinate(255),
  ...claudeCommonMetadata,
  transcript_path: transcriptPath.optional(),
  cwd,
  hook_event_name: z.literal("UserPromptSubmit"),
  // An image-only message reaches the hook with an empty prompt.
  prompt: prompt.or(z.literal("")),
  source: GuardPromptSourceSchema.optional(),
  session_title: z.string().max(4_096).refine((value) => Buffer.byteLength(value, "utf8") <= 4_096).optional(),
  attachments: claudePromptAttachments,
}).strict();
const ClaudePreToolUseSchema = z.object({
  session_id: coordinate(255),
  ...claudeCommonMetadata,
  ...claudeToolModelMetadata,
  transcript_path: transcriptPath.optional(),
  cwd,
  hook_event_name: z.literal("PreToolUse"),
  tool_name: coordinate(64),
  tool_input: toolInput,
  tool_use_id: coordinate(255),
  mcp_server: claudeMcpServer,
}).strict();
const ClaudePostToolUseSchema = z.object({
  session_id: coordinate(255),
  ...claudeCommonMetadata,
  ...claudeToolModelMetadata,
  transcript_path: transcriptPath.optional(),
  cwd,
  hook_event_name: z.literal("PostToolUse"),
  tool_name: coordinate(64),
  tool_input: toolInput,
  tool_response: z.unknown().optional(),
  tool_use_id: coordinate(255),
  duration_ms: z.number().finite().nonnegative().optional(),
  mcp_server: claudeMcpServer,
}).strict();
const ClaudeSessionEndSchema = z.object({
  session_id: coordinate(255),
  ...claudeCommonMetadata,
  transcript_path: transcriptPath,
  cwd,
  hook_event_name: z.literal("SessionEnd"),
  reason: coordinate(64),
}).strict();

// Codex CLI 0.153.4 generated command-hook schemas require the metadata
// below. The Guard keeps its narrower object-only tool input authority while
// requiring each pinned native coordinate and rejecting every unknown field.
const CodexUserPromptSubmitSchema = z.object({
  cwd,
  ...documentedAgentMetadata,
  hook_event_name: z.literal("UserPromptSubmit"),
  model: coordinate(255),
  permission_mode: codexPermissionMode,
  prompt,
  session_id: coordinate(255),
  transcript_path: nullableTranscriptPath,
  turn_id: coordinate(255),
}).strict();
const CodexPreToolUseSchema = z.object({
  cwd,
  ...documentedAgentMetadata,
  hook_event_name: z.literal("PreToolUse"),
  model: coordinate(255),
  permission_mode: codexPermissionMode,
  session_id: coordinate(255),
  tool_input: toolInput,
  tool_name: coordinate(64),
  tool_use_id: coordinate(255),
  transcript_path: nullableTranscriptPath,
  turn_id: coordinate(255),
}).strict();
const CodexPostToolUseSchema = z.object({
  cwd,
  ...documentedAgentMetadata,
  hook_event_name: z.literal("PostToolUse"),
  model: coordinate(255),
  permission_mode: codexPermissionMode,
  session_id: coordinate(255),
  tool_input: toolInput,
  tool_name: coordinate(64),
  tool_response: requiredNativeJson,
  tool_use_id: coordinate(255),
  transcript_path: nullableTranscriptPath,
  turn_id: coordinate(255),
}).strict();
const CodexSessionEndSchema = z.object({
  session_id: coordinate(255),
  ...documentedAgentMetadata,
  transcript_path: nullableTranscriptPath,
  cwd,
  hook_event_name: z.literal("SessionEnd"),
  reason: z.literal("other"),
}).strict();

const preToolNeutralOutputSchema = z.object({
  hookSpecificOutput: z.object({
    hookEventName: z.literal("PreToolUse"),
  }).strict(),
}).strict();
const preToolDenyOutputSchema = z.object({
  hookSpecificOutput: z.object({
    hookEventName: z.literal("PreToolUse"),
    permissionDecision: z.literal("deny"),
    permissionDecisionReason: z.string().min(1).max(2_048),
  }).strict(),
  systemMessage: z.string().min(1).max(2_048),
}).strict();
const promptOutputSchema = z.object({
  hookSpecificOutput: z.object({
    hookEventName: z.literal("UserPromptSubmit"),
    additionalContext: z.string().min(1).max(4_096),
  }).strict(),
  systemMessage: z.string().min(1).max(4_096),
}).strict();
const postOutputSchema = z.object({
  systemMessage: z.string().min(1).max(4_096),
}).strict();
const sessionEndOutputSchema = z.object({}).strict();

export const NativeHookOutputSchema = z.union([
  preToolNeutralOutputSchema,
  preToolDenyOutputSchema,
  promptOutputSchema,
  postOutputSchema,
  sessionEndOutputSchema,
]);

/** Receives the dotted names of the input fields a codec ignored, never their values. */
export type UnknownFieldSink = (names: readonly string[]) => void;

export interface HookCodec {
  decode(event: HookEventName, raw: unknown, onUnknownFields?: UnknownFieldSink): GuardCommonEvent;
  renderPrompt(result: GuardSideEventResult): unknown;
  renderPreTool(result: GuardDecision): unknown;
  renderPostTool(result: GuardSideEventResult): unknown;
  renderSessionEnd(result: unknown): unknown;
  renderFailure(
    event: HookEventName,
    code: "GUARD_UNAVAILABLE" | "GUARD_PROTOCOL_MISMATCH" | "GUARD_DEADLINE_EXCEEDED",
  ): unknown;
}

type NativeSchemaSet = Readonly<Record<HookEventName, z.ZodTypeAny>>;

/**
 * Claude Code adds hook metadata in its own releases, and every new field used to
 * make Guard refuse the whole input. A Claude input whose only fault is unknown
 * fields is therefore accepted and their names reported. Any other fault, alone or
 * beside an unknown field, still fails, and Codex input stays fully strict.
 */
function parseNative(
  adapter: "claude" | "codex",
  schema: z.ZodTypeAny,
  raw: unknown,
  onUnknownFields: UnknownFieldSink | undefined,
): unknown {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const names = new Set<string>();
  for (const issue of result.error.issues) {
    if (adapter !== "claude" || issue.code !== "unrecognized_keys") throw result.error;
    // Array positions are left out: every attachment of a message has the same fields.
    const parents = issue.path.filter((part) => typeof part === "string");
    for (const key of issue.keys) names.add([...parents, key].join("."));
  }
  onUnknownFields?.([...names].sort());
  // Every known field passed and none is transformed, so the raw values are the parsed ones.
  return raw;
}

function decodeNative(
  adapter: "claude" | "codex",
  schemas: NativeSchemaSet,
  event: HookEventName,
  raw: unknown,
  onUnknownFields?: UnknownFieldSink,
): GuardCommonEvent {
  if (event === "UserPromptSubmit") {
    const native = parseNative(adapter, schemas.UserPromptSubmit, raw, onUnknownFields) as {
      session_id: string;
      prompt: string;
      source?: z.infer<typeof GuardPromptSourceSchema>;
    };
    return GuardCommonEventSchema.parse({
      protocol_version: 1,
      adapter,
      event: "user_prompt_submit",
      session_id: native.session_id,
      prompt: native.prompt,
      // Origin policy lives in Guard (#239); the codec only carries Claude's `source`.
      ...(native.source !== undefined ? { prompt_source: native.source } : {}),
    });
  }
  if (event === "PreToolUse") {
    const native = parseNative(adapter, schemas.PreToolUse, raw, onUnknownFields) as {
      session_id: string;
      cwd: string;
      tool_name: string;
      tool_input: unknown;
      tool_use_id: string;
    };
    return GuardCommonEventSchema.parse({
      protocol_version: 1,
      adapter,
      event: "pre_tool_use",
      session_id: native.session_id,
      cwd: native.cwd,
      tool_name: native.tool_name,
      tool_input: native.tool_input,
      tool_use_id: native.tool_use_id,
    });
  }
  if (event === "SessionEnd") {
    const native = parseNative(adapter, schemas.SessionEnd, raw, onUnknownFields) as { session_id: string; cwd: string };
    return GuardCommonEventSchema.parse({
      protocol_version: 1,
      adapter,
      event: "session_end",
      session_id: native.session_id,
      cwd: native.cwd,
    });
  }
  const native = parseNative(adapter, schemas.PostToolUse, raw, onUnknownFields) as { session_id: string; tool_use_id: string };
  return GuardCommonEventSchema.parse({
    protocol_version: 1,
    adapter,
    event: "post_tool_use",
    session_id: native.session_id,
    tool_use_id: native.tool_use_id,
    ok: true,
  });
}

function promptMessage(result: GuardSideEventResult): string {
  if (result.status === "DENY") return result.code;
  const lines = [result.status, result.summary];
  if ("context" in result && result.context) {
    lines.push(
      `Task: ${result.context.task_alias}`,
      `Task ID: ${result.context.task_id}`,
      `Claim ID: ${result.context.claim_id}`,
      `Work Contract: ${result.context.work_contract_digest}`,
    );
  }
  if (result.status === "APPROVED") {
    lines.push(`Request ID: ${result.request_id}`, `Execution start by: ${result.start_by}`);
  }
  if ("journal_warning" in result && result.journal_warning) lines.push(result.journal_warning);
  return lines.join("\n");
}

function renderPrompt(result: GuardSideEventResult): unknown {
  const message = promptMessage(result);
  return {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: message,
    },
    systemMessage: message,
  };
}

function renderPreTool(result: GuardDecision): unknown {
  if (result.decision === "ALLOW") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
      },
    };
  }
  const message = result.decision === "DENY"
    ? result.code
    : `PERMIT_REQUIRED\n${result.summary}\n${result.approval_command}`;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: message,
    },
    systemMessage: message,
  };
}

function renderPostTool(result: GuardSideEventResult): unknown {
  const warning = "journal_warning" in result ? result.journal_warning : undefined;
  // The NO_STATE_CHANGE status line lets the runtime hook runner hide inert results without matching summary text.
  const message = result.status === "DENY"
    ? result.code
    : result.status === "NO_STATE_CHANGE"
      ? `NO_STATE_CHANGE\n${result.summary}`
      : [result.summary, ...(warning ? [warning] : [])].join("\n");
  return { systemMessage: message };
}

function renderSessionEnd(_result: unknown): unknown {
  return {};
}

export function renderStaticHookFailure(
  event: HookEventName,
  code: "GUARD_UNAVAILABLE" | "GUARD_PROTOCOL_MISMATCH" | "GUARD_DEADLINE_EXCEEDED",
): unknown {
  if (event === "PreToolUse") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: code,
      },
      systemMessage: code,
    };
  }
  if (event === "UserPromptSubmit") {
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: code,
      },
      systemMessage: code,
    };
  }
  return { systemMessage: code };
}

const claudeSchemas: NativeSchemaSet = Object.freeze({
  UserPromptSubmit: ClaudeUserPromptSubmitSchema,
  PreToolUse: ClaudePreToolUseSchema,
  PostToolUse: ClaudePostToolUseSchema,
  SessionEnd: ClaudeSessionEndSchema,
});
const codexSchemas: NativeSchemaSet = Object.freeze({
  UserPromptSubmit: CodexUserPromptSubmitSchema,
  PreToolUse: CodexPreToolUseSchema,
  PostToolUse: CodexPostToolUseSchema,
  SessionEnd: CodexSessionEndSchema,
});

export interface AdapterContractResult {
  contract_version: 1;
  adapter: "claude" | "codex";
  native_version: string;
  fixture_axes: Readonly<{
    prompt_origin: true;
    pre_tool_block: true;
    post_tool_correlation: true;
    session_end_evidence: true;
  }>;
}

export const adapterContractResults: Readonly<Record<"claude" | "codex", AdapterContractResult>> = Object.freeze({
  claude: Object.freeze({
    contract_version: 1,
    adapter: "claude",
    native_version: "2.1.246",
    fixture_axes: Object.freeze({ prompt_origin: true, pre_tool_block: true, post_tool_correlation: true, session_end_evidence: true }),
  }),
  codex: Object.freeze({
    contract_version: 1,
    adapter: "codex",
    native_version: "0.153.4",
    fixture_axes: Object.freeze({ prompt_origin: true, pre_tool_block: true, post_tool_correlation: true, session_end_evidence: true }),
  }),
});

export const claudeHookCodec: HookCodec = Object.freeze({
  decode: (event: HookEventName, raw: unknown, onUnknownFields?: UnknownFieldSink) =>
    decodeNative("claude", claudeSchemas, event, raw, onUnknownFields),
  renderPrompt,
  renderPreTool,
  renderPostTool,
  renderSessionEnd,
  renderFailure: renderStaticHookFailure,
});

export const codexHookCodec: HookCodec = Object.freeze({
  decode: (event: HookEventName, raw: unknown) => decodeNative("codex", codexSchemas, event, raw),
  renderPrompt,
  renderPreTool,
  renderPostTool,
  renderSessionEnd,
  renderFailure: renderStaticHookFailure,
});
