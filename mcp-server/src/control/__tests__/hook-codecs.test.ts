import { describe, expect, it } from "vitest";

import type { GuardCommonEvent } from "../guard-protocol.js";
import type { GuardSideEventResult } from "../guard-service.js";
import type { GuardDecision } from "../schemas.js";

type HookEventName = "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "SessionEnd";

interface HookCodecContract {
  decode(event: HookEventName, raw: unknown): GuardCommonEvent;
  renderPrompt(result: GuardSideEventResult): unknown;
  renderPreTool(result: GuardDecision): unknown;
  renderPostTool(result: GuardSideEventResult): unknown;
  renderSessionEnd(result: unknown): unknown;
  renderFailure(
    event: HookEventName,
    code: "GUARD_UNAVAILABLE" | "GUARD_PROTOCOL_MISMATCH",
  ): unknown;
}

interface HookCodecsModule {
  claudeHookCodec: HookCodecContract;
  codexHookCodec: HookCodecContract;
}

const modulePath = "../hook-codecs.js";
const loadCodecs = async (): Promise<HookCodecsModule> =>
  import(modulePath) as Promise<HookCodecsModule>;

const REQUEST_ID = "req-018f21e0-7b2c-7a00-8000-000000000003";
const OPERATION_ID = "op-018f21e0-7b2c-7a00-8000-000000000004";

const nativePayload = {
  UserPromptSubmit: {
    session_id: "native-session-17",
    cwd: "/srv/worktrees/native-17",
    hook_event_name: "UserPromptSubmit",
    prompt: `/jhw:unlock ${REQUEST_ID}`,
  },
  PreToolUse: {
    session_id: "native-session-17",
    cwd: "/srv/worktrees/native-17",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "git push origin HEAD" },
    tool_use_id: "call-native-17",
  },
  PostToolUse: {
    session_id: "native-session-17",
    cwd: "/srv/worktrees/native-17",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "git push origin HEAD" },
    tool_use_id: "call-native-17",
  },
  SessionEnd: {
    session_id: "native-session-17",
    transcript_path: "/srv/transcripts/native-17.jsonl",
    cwd: "/srv/worktrees/native-17",
    hook_event_name: "SessionEnd",
    reason: "other",
  },
} as const;

function nativePayloadFor(adapter: "claude" | "codex") {
  if (adapter === "claude") return nativePayload;
  return {
    UserPromptSubmit: {
      ...nativePayload.UserPromptSubmit,
      model: "gpt-5-codex",
      permission_mode: "default",
      transcript_path: null,
      turn_id: "codex-turn-17",
    },
    PreToolUse: {
      ...nativePayload.PreToolUse,
      model: "gpt-5-codex",
      permission_mode: "default",
      transcript_path: null,
      turn_id: "codex-turn-17",
    },
    PostToolUse: {
      ...nativePayload.PostToolUse,
      model: "gpt-5-codex",
      permission_mode: "default",
      transcript_path: null,
      turn_id: "codex-turn-17",
      tool_response: { success: true },
    },
    SessionEnd: {
      ...nativePayload.SessionEnd,
      transcript_path: null,
    },
  };
}

const adapters = [
  ["claude", "claudeHookCodec"],
  ["codex", "codexHookCodec"],
] as const;

describe("native hook input codecs", () => {
  it("keeps Claude and Codex as separate codec authorities", async () => {
    // Break caught: one permissive shared object silently accepts schema drift in both adapters.
    const codecs = await loadCodecs();
    expect(codecs.claudeHookCodec).not.toBe(codecs.codexHookCodec);
  });

  it.each(adapters)("maps exact snake_case %s coordinates into Guard events", async (adapter, key) => {
    // Break caught: a native coordinate is renamed, dropped, synthesized, or mapped to the wrong Guard variant.
    const codec = (await loadCodecs())[key];
    const payload = nativePayloadFor(adapter);

    expect(codec.decode("UserPromptSubmit", payload.UserPromptSubmit)).toEqual({
      protocol_version: 1,
      adapter,
      event: "user_prompt_submit",
      session_id: "native-session-17",
      prompt: `/jhw:unlock ${REQUEST_ID}`,
    });
    expect(codec.decode("PreToolUse", payload.PreToolUse)).toEqual({
      protocol_version: 1,
      adapter,
      event: "pre_tool_use",
      session_id: "native-session-17",
      cwd: "/srv/worktrees/native-17",
      tool_name: "Bash",
      tool_input: { command: "git push origin HEAD" },
      tool_use_id: "call-native-17",
    });
    expect(codec.decode("PostToolUse", payload.PostToolUse)).toEqual({
      protocol_version: 1,
      adapter,
      event: "post_tool_use",
      session_id: "native-session-17",
      tool_use_id: "call-native-17",
      ok: true,
    });
    expect(codec.decode("SessionEnd", payload.SessionEnd)).toEqual({
      protocol_version: 1,
      adapter,
      event: "session_end",
      session_id: "native-session-17",
      cwd: "/srv/worktrees/native-17",
    });
  });

  it("accepts the empty prompt Claude Code sends for an image-only message", async () => {
    // Break caught: an image-only Claude prompt (prompt: "") fails decode and surfaces GUARD_PROTOCOL_MISMATCH.
    const codec = (await loadCodecs()).claudeHookCodec;
    const raw = {
      session_id: "native-session-17",
      transcript_path: "/srv/transcripts/native-17.jsonl",
      cwd: "/srv/worktrees/native-17",
      prompt_id: "prompt-17",
      permission_mode: "default",
      hook_event_name: "UserPromptSubmit",
      prompt: "",
    };

    expect(codec.decode("UserPromptSubmit", raw)).toEqual({
      protocol_version: 1,
      adapter: "claude",
      event: "user_prompt_submit",
      session_id: "native-session-17",
      prompt: "",
    });
  });

  it("still rejects an empty Codex prompt", async () => {
    // Preservation: the Claude-only evidence must not widen the Codex parser.
    const codec = (await loadCodecs()).codexHookCodec;
    expect(() => codec.decode("UserPromptSubmit", {
      ...nativePayloadFor("codex").UserPromptSubmit,
      prompt: "",
    })).toThrow();
  });

  it.each(adapters)("uses only prompt as the authoritative %s prompt field", async (adapter, key) => {
    // Break caught: fallback text such as user_prompt or an embedded transcript can approve a permit.
    const codec = (await loadCodecs())[key];
    const raw = {
      ...nativePayloadFor(adapter).UserPromptSubmit,
      prompt: "literal-user-prompt",
      user_prompt: `/jhw:unlock ${REQUEST_ID}`,
    };

    if (adapter === "codex") expect(() => codec.decode("UserPromptSubmit", raw)).toThrow();
    else expect(codec.decode("UserPromptSubmit", raw)).toMatchObject({ prompt: "literal-user-prompt" });
    expect(() => codec.decode("UserPromptSubmit", {
      session_id: raw.session_id,
      cwd: raw.cwd,
      hook_event_name: raw.hook_event_name,
      user_prompt: raw.user_prompt,
    })).toThrow();
  });

  it.each(adapters)("rejects %s event argument and payload disagreement", async (adapter, key) => {
    // Break caught: a PreToolUse payload is decoded through a less restrictive side-event branch.
    const codec = (await loadCodecs())[key];
    for (const event of ["UserPromptSubmit", "PostToolUse"] as const) {
      expect(() => codec.decode(event, nativePayloadFor(adapter).PreToolUse)).toThrow();
    }
  });

  it.each(adapters)("rejects missing and empty required %s coordinates", async (adapter, key) => {
    // Break caught: deleting or emptying any event-required native coordinate reaches Guard as ambient/default state.
    const codec = (await loadCodecs())[key];
    const cases: Array<[HookEventName, Record<string, unknown>, readonly string[]]> = [
      [
        "UserPromptSubmit",
        nativePayloadFor(adapter).UserPromptSubmit,
        ["session_id", "cwd", "prompt"],
      ],
      [
        "PreToolUse",
        nativePayloadFor(adapter).PreToolUse,
        ["session_id", "cwd", "tool_name", "tool_input", "tool_use_id"],
      ],
      [
        "PostToolUse",
        nativePayloadFor(adapter).PostToolUse,
        ["session_id", "cwd", "tool_name", "tool_input", "tool_use_id"],
      ],
      [
        "SessionEnd",
        nativePayloadFor(adapter).SessionEnd,
        ["session_id", "cwd", "reason"],
      ],
    ];
    for (const [event, fixture, fields] of cases) {
      for (const field of fields) {
        const missing = { ...fixture };
        delete missing[field];
        expect(() => codec.decode(event, missing), `${event}.${field} missing`).toThrow();
        // Claude sends an empty prompt for an image-only message; covered by its own test.
        if (adapter === "claude" && event === "UserPromptSubmit" && field === "prompt") continue;
        expect(
          () => codec.decode(event, { ...fixture, [field]: "" }),
          `${event}.${field} empty`,
        ).toThrow();
      }
    }
  });

  it.each(adapters)("never passes an unknown top-level %s payload field to Guard", async (adapter, key) => {
    // Break caught: a permissive passthrough begins treating unreviewed native fields as adapter authority.
    const codec = (await loadCodecs())[key];
    const known = nativePayloadFor(adapter).PreToolUse;
    const decode = () => codec.decode("PreToolUse", { ...known, prompt: `/jhw:unlock ${REQUEST_ID}` });
    if (adapter === "codex") expect(decode).toThrow();
    else expect(decode()).toEqual(codec.decode("PreToolUse", known));
  });
});

describe("native hook response renderers", () => {
  it.each(adapters)("renders %s SessionEnd as an authority-neutral object", async (_adapter, key) => {
    const codec = (await loadCodecs())[key];
    expect(codec.renderSessionEnd({ status: "RECORDED" })).toEqual({});
  });

  it.each(adapters)("renders the exact %s hard-deny object", async (_adapter, key) => {
    // Break caught: a hard deny becomes an allow, advisory-only message, or non-native response shape.
    const codec = (await loadCodecs())[key];
    expect(codec.renderPreTool({
      decision: "DENY",
      code: "GUARD_WORKTREE_MISMATCH",
      summary: "Worktree identity does not match",
    })).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "GUARD_WORKTREE_MISMATCH",
      },
      systemMessage: "GUARD_WORKTREE_MISMATCH",
    });
  });

  it.each(adapters)("renders neutral %s allow semantics without a permission override", async (_adapter, key) => {
    // Break caught: ALLOW reintroduces a native permission override or retains a stale deny message.
    const codec = (await loadCodecs())[key];
    expect(codec.renderPreTool({
      decision: "ALLOW",
      operation_id: OPERATION_ID,
      summary: "Read repository status",
      execution_boundary: "hook",
    })).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
      },
    });
  });

  it.each(adapters)("renders bounded %s permit instructions exactly once per native message", async (_adapter, key) => {
    // Break caught: adapter-generated approval syntax or duplicate commands make the one-shot permit ambiguous.
    const codec = (await loadCodecs())[key];
    const approvalCommand = `/jhw:unlock ${REQUEST_ID}`;
    const expectedMessage = `PERMIT_REQUIRED\nRun the protected board probe\n${approvalCommand}`;
    const rendered = codec.renderPreTool({
      decision: "PERMIT_REQUIRED",
      operation_id: OPERATION_ID,
      request_id: REQUEST_ID,
      summary: "Run the protected board probe",
      approval_command: approvalCommand,
      approval_expires_at: "2026-08-25T06:10:00.000Z",
    });

    expect(rendered).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expectedMessage,
      },
      systemMessage: expectedMessage,
    });
    const native = rendered as {
      hookSpecificOutput: { permissionDecisionReason: string };
      systemMessage: string;
    };
    for (const message of [native.hookSpecificOutput.permissionDecisionReason, native.systemMessage]) {
      expect(message.split(approvalCommand)).toHaveLength(2);
      expect(message.split("Run the protected board probe")).toHaveLength(2);
    }
  });

  it.each(adapters)("renders bounded %s prompt context and post-tool warnings", async (_adapter, key) => {
    // Break caught: side-event results disappear, so users lose current Task context or completion warnings.
    const codec = (await loadCodecs())[key];
    const promptResult: GuardSideEventResult = {
      status: "NO_STATE_CHANGE",
      event: "user_prompt_submit",
      summary: "Prompt did not change Guard authority",
      context: {
        task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
        claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
        task_alias: "local-hardening",
        work_contract_digest: "a".repeat(64),
      },
    };
    const postResult: GuardSideEventResult = {
      status: "DENY",
      event: "post_tool_use",
      code: "GUARD_PERMIT_MISMATCH",
      summary: "Guard permit binding does not match",
    };

    const prompt = JSON.stringify(codec.renderPrompt(promptResult));
    const post = JSON.stringify(codec.renderPostTool(postResult));
    expect(prompt).toContain("Prompt did not change Guard authority");
    expect(prompt).toContain("local-hardening");
    expect(prompt).toContain("tsk-018f21e0-7b2c-7a00-8000-000000000001");
    expect(post).toContain("GUARD_PERMIT_MISMATCH");
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(12 * 1024);
    expect(Buffer.byteLength(post, "utf8")).toBeLessThanOrEqual(12 * 1024);
  });

  it.each(adapters)("marks inert %s post-tool results with a NO_STATE_CHANGE status line", async (_adapter, key) => {
    // Break caught: an inert observe-mode PostToolUse renders like a real completion, so the runtime runner
    // cannot hide the repeated observe notice without also hiding completion, failure, or deny notices.
    const codec = (await loadCodecs())[key];
    expect(codec.renderPostTool({
      status: "NO_STATE_CHANGE",
      event: "post_tool_use",
      summary: "Observe mode does not complete permits",
    })).toEqual({ systemMessage: "NO_STATE_CHANGE\nObserve mode does not complete permits" });
    // Preservation: completion, failure, deny, and journal warnings keep their existing text.
    const binding = {
      event: "post_tool_use",
      request_id: REQUEST_ID,
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
    } as const;
    expect(codec.renderPostTool({
      ...binding,
      status: "COMPLETED",
      summary: "Guarded tool completed",
      journal_warning: "GUARD_JOURNAL_UNAVAILABLE",
    })).toEqual({ systemMessage: "Guarded tool completed\nGUARD_JOURNAL_UNAVAILABLE" });
    expect(codec.renderPostTool({ ...binding, status: "FAILED", summary: "Guarded tool failed" }))
      .toEqual({ systemMessage: "Guarded tool failed" });
    expect(codec.renderPostTool({
      status: "DENY",
      event: "post_tool_use",
      code: "GUARD_PERMIT_MISMATCH",
      summary: "Guard permit binding does not match",
      journal_warning: "GUARD_JOURNAL_UNAVAILABLE",
    })).toEqual({ systemMessage: "GUARD_PERMIT_MISMATCH" });
  });

  it.each(adapters)("never reflects raw %s prompt or tool input bytes", async (adapter, key) => {
    // Break caught: failure/decision rendering serializes the native request and leaks prompt or tool arguments.
    const codec = (await loadCodecs())[key];
    const promptSecret = "prompt-secret-7c592c";
    const toolSecret = "tool-input-secret-6f41e9";
    const decodedPrompt = codec.decode("UserPromptSubmit", {
      ...nativePayloadFor(adapter).UserPromptSubmit,
      prompt: promptSecret,
    });
    const decodedTool = codec.decode("PreToolUse", {
      ...nativePayloadFor(adapter).PreToolUse,
      tool_input: { command: `deploy --token=${toolSecret}` },
    });
    const rendered = JSON.stringify([
      decodedPrompt.event === "user_prompt_submit"
        ? codec.renderPrompt({
          status: "DENY",
          event: "user_prompt_submit",
          code: "GUARD_PROTOCOL_MISMATCH",
          summary: "Guard protocol input is invalid",
        })
        : null,
      decodedTool.event === "pre_tool_use"
        ? codec.renderPreTool({
          decision: "DENY",
          code: "GUARD_UNAVAILABLE",
          summary: "Guard state or authority is unavailable",
        })
        : null,
      codec.renderFailure("PreToolUse", "GUARD_UNAVAILABLE"),
    ]);

    expect(rendered).not.toContain(promptSecret);
    expect(rendered).not.toContain(toolSecret);
  });

  it.each(adapters)("renders fail-closed %s transport failures for all events", async (_adapter, key) => {
    // Break caught: a transport failure returns an empty object and native PreToolUse silently continues.
    const codec = (await loadCodecs())[key];
    expect(codec.renderFailure("PreToolUse", "GUARD_UNAVAILABLE")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "GUARD_UNAVAILABLE",
      },
      systemMessage: "GUARD_UNAVAILABLE",
    });
    expect(JSON.stringify(codec.renderFailure("UserPromptSubmit", "GUARD_PROTOCOL_MISMATCH")))
      .toContain("GUARD_PROTOCOL_MISMATCH");
    expect(JSON.stringify(codec.renderFailure("PostToolUse", "GUARD_UNAVAILABLE")))
      .toContain("GUARD_UNAVAILABLE");
  });
});
