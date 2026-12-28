import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { normalizeOperation, type NormalizeOperationContext } from "../operation-normalizer.js";
import { parseGuardUnlockPrompt, type GuardCommonEvent, type PreToolUseEvent } from "../guard-protocol.js";
import { NativeHookOutputSchema } from "../hook-codecs.js";
import type { GuardSideEventResult } from "../guard-service.js";
import type { GuardDecision } from "../schemas.js";

type HookEventName = "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "SessionEnd";
type Adapter = "claude" | "codex";

interface HookCodecContract {
  decode(event: HookEventName, raw: unknown, onUnknownFields?: (names: readonly string[]) => void): GuardCommonEvent;
  renderPreTool(result: GuardDecision): unknown;
}

interface AdapterContractResult {
  contract_version: 1;
  adapter: Adapter;
  native_version: string;
  fixture_axes: {
    prompt_origin: true;
    pre_tool_block: true;
    post_tool_correlation: true;
    session_end_evidence: true;
  };
}

interface HookCodecsModule {
  claudeHookCodec: HookCodecContract;
  codexHookCodec: HookCodecContract;
  adapterContractResults: Readonly<Record<Adapter, AdapterContractResult>>;
}

interface HookAdapterModule {
  runHookAdapter(
    argv: readonly string[],
    raw: string | Uint8Array,
    guard: {
      submitUserPrompt(event: unknown): Promise<GuardSideEventResult>;
      evaluatePreTool(event: unknown): Promise<GuardDecision>;
      completePostTool(event: unknown): Promise<GuardSideEventResult>;
    },
  ): Promise<{ exitCode: 0; stdout: string; stderr: "" }>;
}

const modulePath = "../hook-codecs.js";
const loadCodecs = async (): Promise<HookCodecsModule> => import(modulePath) as Promise<HookCodecsModule>;
const loadAdapter = async (): Promise<HookAdapterModule> => import("../hook-adapter.js") as Promise<HookAdapterModule>;
const fixtureRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../__fixtures__/hooks");
const REQUEST_ID = "req-018f21e0-7b2c-7a00-8000-000000000003";
const TASK_ID = "tsk-018f21e0-7b2c-7a00-8000-000000000001";
const CLAIM_ID = "clm-018f21e0-7b2c-7a00-8000-000000000002";
const KEY = Buffer.alloc(32, 0x71);
const roots: string[] = [];

type HookFixture =
  | "user-prompt-submit"
  | "pre-tool-edit"
  | "post-tool-edit"
  | "session-end"
  | "pre-tool-mcp"
  | "session-end-prompt-id";

// The only keys decode may copy into each Guard event; native metadata never appears here.
const GUARD_EVENT_KEYS: Readonly<Record<HookEventName, readonly string[]>> = {
  UserPromptSubmit: ["adapter", "event", "prompt", "protocol_version", "session_id"],
  PreToolUse: ["adapter", "cwd", "event", "protocol_version", "session_id", "tool_input", "tool_name", "tool_use_id"],
  PostToolUse: ["adapter", "event", "ok", "protocol_version", "session_id", "tool_use_id"],
  SessionEnd: ["adapter", "cwd", "event", "protocol_version", "session_id"],
};

function fixtureBytes(adapter: Adapter, fixture: HookFixture): Buffer {
  return readFileSync(join(fixtureRoot, adapter, `${fixture}.json`));
}

function fixtureJson(adapter: Adapter, fixture: HookFixture): Record<string, unknown> {
  return JSON.parse(fixtureBytes(adapter, fixture).toString("utf8")) as Record<string, unknown>;
}

function codec(module: HookCodecsModule, adapter: Adapter): HookCodecContract {
  return adapter === "claude" ? module.claudeHookCodec : module.codexHookCodec;
}

async function normalizationContext(adapter: Adapter, root: string): Promise<NormalizeOperationContext> {
  return {
    evaluation_stage: "hook",
    task_id: TASK_ID,
    claim_id: CLAIM_ID,
    session_id: `${adapter}-contract-session-01`,
    cwd_worktree_ref: "wt-adapter-contract",
    trusted_worktree_path: root,
    repository: { kind: "repository", id: "repo-adapter-contract" },
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("recorded native hook contracts", () => {
  it("catches native schema drift by decoding every sanitized fixture byte-for-byte", async () => {
    const codecs = await loadCodecs();
    for (const adapter of ["claude", "codex"] as const) {
      expect(codec(codecs, adapter).decode("UserPromptSubmit", fixtureJson(adapter, "user-prompt-submit")))
        .toMatchObject({ adapter, event: "user_prompt_submit" });
      expect(codec(codecs, adapter).decode("PreToolUse", fixtureJson(adapter, "pre-tool-edit")))
        .toMatchObject({ adapter, event: "pre_tool_use" });
      expect(codec(codecs, adapter).decode("PostToolUse", fixtureJson(adapter, "post-tool-edit")))
        .toMatchObject({ adapter, event: "post_tool_use" });
      expect(codec(codecs, adapter).decode("SessionEnd", fixtureJson(adapter, "session-end")))
        .toMatchObject({ adapter, event: "session_end" });
    }
    // Recorded from Claude Code 2.1.322: an MCP tool call and a SessionEnd after a prompt.
    expect(codecs.claudeHookCodec.decode("PreToolUse", fixtureJson("claude", "pre-tool-mcp")))
      .toMatchObject({ adapter: "claude", event: "pre_tool_use", tool_name: "mcp__repowire__whoami" });
    expect(codecs.claudeHookCodec.decode("SessionEnd", fixtureJson("claude", "session-end-prompt-id")))
      .toMatchObject({ adapter: "claude", event: "session_end" });
  });

  it("catches documented subagent metadata rejection without treating it as Guard authority", async () => {
    const codecs = await loadCodecs();
    for (const adapter of ["claude", "codex"] as const) {
      const decoded = codec(codecs, adapter).decode("PreToolUse", {
        ...fixtureJson(adapter, "pre-tool-edit"),
        agent_id: `${adapter}-subagent-01`,
        agent_type: "Explore",
      });
      expect(decoded).toMatchObject({ adapter, event: "pre_tool_use" });
      expect(decoded).not.toHaveProperty("agent_id");
      expect(decoded).not.toHaveProperty("agent_type");
    }
  });

  it("catches Claude effort schema drift while discarding valid effort from Guard authority", async () => {
    const codecs = await loadCodecs();
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      const fixture = event === "PreToolUse" ? "pre-tool-edit" : "post-tool-edit";
      const native = fixtureJson("claude", fixture);
      const decoded = codecs.claudeHookCodec.decode(event, native);
      expect(decoded).not.toHaveProperty("effort");
      for (const effort of [
        { level: "turbo" },
        { level: "turbo", unreviewed: true },
        { level: 3 },
        {},
      ]) expect(() => codecs.claudeHookCodec.decode(event, { ...native, effort })).toThrow();
    }
  });

  it("accepts Claude Code 2.1.346 tool model and context window metadata without changing the Guard event", async () => {
    const { claudeHookCodec, codexHookCodec } = await loadCodecs();
    const model = "claude-opus-5-5";
    const context_window = { context_window_size: 1_000_000 };
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      const fixture = event === "PreToolUse" ? "pre-tool-edit" : "post-tool-edit";
      const native = fixtureJson("claude", fixture);
      const expected = claudeHookCodec.decode(event, native);
      for (const metadata of [{ model }, { context_window }, { model, context_window }]) {
        expect(claudeHookCodec.decode(event, { ...native, ...metadata })).toEqual(expected);
      }
      for (const metadata of [
        { model: 1 }, { model: "" }, { context_window: {} },
        { context_window: { context_window_size: -1 } },
        { context_window: { context_window_size: 1.5 } },
        { context_window: { context_window_size: -1, unknown: true } },
      ]) {
        expect(() => claudeHookCodec.decode(event, { ...native, ...metadata })).toThrow();
      }
      expect(() => codexHookCodec.decode(event, { ...fixtureJson("codex", fixture), context_window })).toThrow();
    }
  });

  it("catches Claude MCP server metadata rejection without treating it as Guard authority", async () => {
    const codecs = await loadCodecs();
    const recorded = fixtureJson("claude", "pre-tool-mcp");
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      // The 2.1.322 hook input builder adds the same mcp_server field to PostToolUse.
      const native = event === "PreToolUse" ? recorded : {
        ...fixtureJson("claude", "post-tool-edit"),
        tool_name: recorded.tool_name,
        tool_input: recorded.tool_input,
        mcp_server: recorded.mcp_server,
      };
      const decoded = codecs.claudeHookCodec.decode(event, native);
      expect(Object.keys(decoded).sort()).toEqual(GUARD_EVENT_KEYS[event]);
      if (event === "PreToolUse") expect(decoded).toMatchObject({ tool_name: "mcp__repowire__whoami" });
      expect(() => codecs.claudeHookCodec.decode(event, {
        ...native,
        mcp_server: { name: "repowire", source: "claudeai" },
      })).not.toThrow();
      for (const mcpServer of [
        { name: "repowire" },
        { name: "", source: "user" },
        { name: "repowire", unreviewed: true },
        "repowire",
      ]) expect(() => codecs.claudeHookCodec.decode(event, { ...native, mcp_server: mcpServer })).toThrow();
      const codexFixture = event === "PreToolUse" ? "pre-tool-edit" : "post-tool-edit";
      expect(() => codecs.codexHookCodec.decode(event, {
        ...fixtureJson("codex", codexFixture),
        mcp_server: recorded.mcp_server,
      })).toThrow();
    }
  });

  it("catches Claude common metadata rejection on every event", async () => {
    const codecs = await loadCodecs();
    const events: ReadonlyArray<readonly [HookEventName, HookFixture]> = [
      ["UserPromptSubmit", "user-prompt-submit"],
      ["PreToolUse", "pre-tool-edit"],
      ["PostToolUse", "post-tool-edit"],
      ["SessionEnd", "session-end"],
    ];
    const claudeOnly = {
      prompt_id: "018f21e0-7b2c-7a00-8000-000000000011",
      effort: { level: "high" },
      scratchpad_dir: "/workspace/adapter-contract/.scratchpad",
    };
    for (const [event, fixture] of events) {
      const native = { ...fixtureJson("claude", fixture), ...claudeOnly, permission_mode: "default" };
      const decoded = codecs.claudeHookCodec.decode(event, native);
      expect(Object.keys(decoded).sort(), event).toEqual(GUARD_EVENT_KEYS[event]);
      expect(() => codecs.claudeHookCodec.decode(event, { ...native, scratchpad_dir: "" }), event).toThrow();
      expect(() => codecs.claudeHookCodec.decode(event, { ...native, effort: { level: "turbo" } }), event).toThrow();
      for (const [field, value] of Object.entries(claudeOnly)) {
        expect(
          () => codecs.codexHookCodec.decode(event, { ...fixtureJson("codex", fixture), [field]: value }),
          `codex ${event}.${field}`,
        ).toThrow();
      }
    }
  });

  it("catches Claude prompt source and title drift and carries the source to Guard instead of rejecting unlocks", async () => {
    const codecs = await loadCodecs();
    // Claude Code 2.1.322 omits source on ordinary prompts, so a source-less
    // unlock still decodes; origin-based unlock decisions are made by Guard (#239).
    const unlock = fixtureJson("claude", "user-prompt-submit");
    const ordinary = { ...unlock, prompt: "summarize the adapter contract" };
    const sources = ["user", "sdk", "system", "loop_wakeup", "schedule_wakeup", "poll_event"];
    for (const source of sources) {
      const decoded = codecs.claudeHookCodec.decode("UserPromptSubmit", {
        ...ordinary,
        source,
        session_title: "renamed adapter contract session",
      });
      expect(Object.keys(decoded).sort(), source).toEqual([...GUARD_EVENT_KEYS.UserPromptSubmit, "prompt_source"].sort());
      expect(decoded, source).toMatchObject({ prompt_source: source });
    }
    const sourceless = codecs.claudeHookCodec.decode("UserPromptSubmit", unlock);
    expect(sourceless).toMatchObject({ prompt: unlock.prompt });
    expect(Object.keys(sourceless).sort()).toEqual(GUARD_EVENT_KEYS.UserPromptSubmit);
    expect(codecs.claudeHookCodec.decode("UserPromptSubmit", { ...unlock, source: "user" }))
      .toMatchObject({ prompt: unlock.prompt, prompt_source: "user" });
    // A non-user unlock now decodes so Guard can refuse it with its dedicated code and journal it.
    for (const source of sources.filter((value) => value !== "user")) {
      expect(codecs.claudeHookCodec.decode("UserPromptSubmit", { ...unlock, source }), source)
        .toMatchObject({ prompt: unlock.prompt, prompt_source: source });
      expect(
        codecs.claudeHookCodec.decode("UserPromptSubmit", { ...unlock, prompt: "/jhw:unlock", source }),
        `${source} prefix only`,
      ).toMatchObject({ prompt: "/jhw:unlock", prompt_source: source });
    }
    for (const drift of [{ source: "operator" }, { source: "" }, { session_title: 7 }]) {
      expect(() => codecs.claudeHookCodec.decode("UserPromptSubmit", { ...ordinary, ...drift })).toThrow();
    }
    for (const field of [{ source: "user" }, { session_title: "renamed adapter contract session" }]) {
      expect(() => codecs.codexHookCodec.decode("UserPromptSubmit", {
        ...fixtureJson("codex", "user-prompt-submit"),
        ...field,
      })).toThrow();
    }
  });

  it("accepts Claude Code 2.1.348 prompt attachments without changing the Guard event", async () => {
    const { claudeHookCodec } = await loadCodecs();
    // Shape recorded from Claude Code 2.1.358 for a message with a pasted image.
    const image = { type: "image", media_type: "image/png", file_path: "/workspace/adapter-contract/tool-results/image-1.png" };
    const native = fixtureJson("claude", "user-prompt-submit");
    for (const prompt of [native.prompt, "describe the attached image", ""]) {
      const expected = claudeHookCodec.decode("UserPromptSubmit", { ...native, prompt });
      expect(Object.keys(expected).sort()).toEqual(GUARD_EVENT_KEYS.UserPromptSubmit);
      for (const attachments of [
        [image],
        [image, { type: "document", media_type: "application/pdf" }],
        [{ type: "image" }, { type: "document" }],
        [],
      ]) {
        expect(claudeHookCodec.decode("UserPromptSubmit", { ...native, prompt, attachments })).toEqual(expected);
      }
    }
  });

  it("rejects malformed Claude prompt attachments and attachments in a Codex prompt", async () => {
    const { claudeHookCodec, codexHookCodec } = await loadCodecs();
    const image = { type: "image", media_type: "image/png", file_path: "/workspace/adapter-contract/tool-results/image-1.png" };
    const native = fixtureJson("claude", "user-prompt-submit");
    for (const attachments of [
      null, image, "image", [null], ["image"], [{}],
      [{ ...image, type: "video" }], [{ ...image, media_type: "" }], [{ ...image, media_type: 1 }],
      [{ ...image, file_path: "" }], [{ ...image, file_path: "/workspace/a\nb.png" }],
      [{ ...image, file_path: `/${"a".repeat(4_096)}` }],
      [{ ...image, type: "video", unknown: true }], [image, { media_type: "image/png", unknown: true }],
    ]) {
      expect(
        () => claudeHookCodec.decode("UserPromptSubmit", { ...native, attachments }),
        JSON.stringify(attachments).slice(0, 120),
      ).toThrow();
    }
    expect(() => codexHookCodec.decode("UserPromptSubmit", {
      ...fixtureJson("codex", "user-prompt-submit"),
      attachments: [image],
    })).toThrow();
  });

  it("ignores unknown Claude fields wherever they appear and reports only their names", async () => {
    const { claudeHookCodec } = await loadCodecs();
    const known = {
      effort: { level: "high" }, context_window: { context_window_size: 1_000_000 },
      mcp_server: { name: "repowire", source: "user" }, attachments: [{ type: "image" }],
    };
    const cases: ReadonlyArray<readonly [HookEventName, HookFixture, ReadonlyArray<keyof typeof known>]> = [
      ["UserPromptSubmit", "user-prompt-submit", ["effort", "attachments"]],
      ["PreToolUse", "pre-tool-edit", ["effort", "context_window", "mcp_server"]],
      ["PostToolUse", "post-tool-edit", ["effort", "context_window", "mcp_server"]],
      ["SessionEnd", "session-end", ["effort"]],
    ];
    for (const [event, fixture, objects] of cases) {
      const native = {
        ...fixtureJson("claude", fixture), ...Object.fromEntries(objects.map((field) => [field, known[field]])),
      };
      const quiet: string[][] = [];
      const expected = claudeHookCodec.decode(event, native, (names) => quiet.push([...names]));
      expect(quiet, event).toEqual([]);

      const later = {
        ...native, z_new: { secret: "value" }, a_new: "value",
        ...Object.fromEntries(objects.map((field) => [field, Array.isArray(known[field])
          ? [{ ...known.attachments[0], inner_new: 1 }, { ...known.attachments[0], inner_new: 2 }]
          : { ...known[field], inner_new: 1 }])),
      };
      const seen: string[][] = [];
      expect(claudeHookCodec.decode(event, later, (names) => seen.push([...names])), event).toEqual(expected);
      expect(seen, event).toEqual([["a_new", ...objects.map((field) => `${field}.inner_new`), "z_new"].sort()]);
      expect(claudeHookCodec.decode(event, later), `${event} without a sink`).toEqual(expected);
    }
  });

  it("still rejects a missing or wrong known Claude field beside an unknown one, without reporting names", async () => {
    const { claudeHookCodec } = await loadCodecs();
    const cases: ReadonlyArray<readonly [HookEventName, HookFixture, string]> = [
      ["UserPromptSubmit", "user-prompt-submit", "prompt"], ["PreToolUse", "pre-tool-edit", "tool_use_id"],
      ["PostToolUse", "post-tool-edit", "tool_use_id"], ["SessionEnd", "session-end", "reason"],
    ];
    for (const [event, fixture, required] of cases) {
      const native: Record<string, unknown> = { ...fixtureJson("claude", fixture), brand_new: true };
      const { [required]: _dropped, ...missing } = native;
      const seen: unknown[] = [];
      for (const input of [
        missing, { ...native, [required]: 7 }, { ...native, session_id: "" }, { ...native, permission_mode: "turbo" },
        { ...native, hook_event_name: "Unknown" },
      ]) expect(() => claudeHookCodec.decode(event, input, (names) => seen.push(names)), event).toThrow();
      expect(seen).toEqual([]);
    }
  });

  it("keeps rejecting unknown Codex fields", async () => {
    const { codexHookCodec } = await loadCodecs();
    for (const [event, fixture] of [
      ["UserPromptSubmit", "user-prompt-submit"], ["PreToolUse", "pre-tool-edit"],
      ["PostToolUse", "post-tool-edit"], ["SessionEnd", "session-end"],
    ] as const) {
      expect(() => codexHookCodec.decode(event, { ...fixtureJson("codex", fixture), brand_new: true }), event).toThrow();
    }
  });

  it("delivers the unchanged prompt of a Claude message with attachments to submitUserPrompt", async () => {
    const { runHookAdapter } = await loadAdapter();
    const received: GuardCommonEvent[] = [];
    const unused = async (): Promise<never> => { throw new Error("unused guard method"); };
    const guard = {
      submitUserPrompt: async (event: unknown): Promise<GuardSideEventResult> => {
        received.push(event as GuardCommonEvent);
        return { status: "NO_STATE_CHANGE", event: "user_prompt_submit", summary: "Prompt recorded" };
      },
      evaluatePreTool: unused,
      completePostTool: unused,
    };
    const prompt = " 이 그림을 봐줘 \n";
    const raw = Buffer.from(JSON.stringify({
      ...fixtureJson("claude", "user-prompt-submit"),
      prompt,
      attachments: [{ type: "image", media_type: "image/png", file_path: "/workspace/adapter-contract/image-1.png" }],
    }), "utf8");
    const result = await runHookAdapter(["--adapter", "claude", "--event", "UserPromptSubmit"], raw, guard);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toContain("NO_STATE_CHANGE");
    expect(result.stdout).not.toContain("GUARD_PROTOCOL_MISMATCH");
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ event: "user_prompt_submit", prompt });
    expect(Object.keys(received[0] ?? {}).sort()).toEqual(GUARD_EVENT_KEYS.UserPromptSubmit);
  });

  it("catches omitted Codex 0.149.1 required native coordinates before Guard evaluation", async () => {
    const codecs = await loadCodecs();
    const required: ReadonlyArray<readonly [
      HookEventName,
      "user-prompt-submit" | "pre-tool-edit" | "post-tool-edit",
      readonly string[],
    ]> = [
      ["UserPromptSubmit", "user-prompt-submit", ["model", "permission_mode", "transcript_path", "turn_id"]],
      ["PreToolUse", "pre-tool-edit", ["model", "permission_mode", "transcript_path", "turn_id"]],
      ["PostToolUse", "post-tool-edit", ["model", "permission_mode", "transcript_path", "turn_id", "tool_response"]],
    ];

    for (const [event, fixture, fields] of required) {
      for (const field of fields) {
        const native = fixtureJson("codex", fixture);
        delete native[field];
        expect(() => codecs.codexHookCodec.decode(event, native), `${event}.${field}`).toThrow();
      }
    }
  });

  it("catches adapter normalization drift by preserving equal edit requirements, risk, and boundary", async () => {
    const codecs = await loadCodecs();
    const root = await mkdtemp(join(tmpdir(), "hook-contract-"));
    roots.push(root);
    await Promise.all([mkdir(join(root, ".git")), mkdir(join(root, "src"))]);
    const [claudeContext, codexContext] = await Promise.all([
      normalizationContext("claude", root),
      normalizationContext("codex", root),
    ]);
    const pre = (adapter: Adapter): PreToolUseEvent => codec(codecs, adapter).decode("PreToolUse", {
      ...fixtureJson(adapter, "pre-tool-edit"),
      cwd: root,
      tool_input: {
        file_path: join(root, "src", "example.ts"),
        old_string: "export const value = 1;",
        new_string: "export const value = 2;",
      },
    }) as PreToolUseEvent;
    const [claude, codex] = await Promise.all([
      normalizeOperation(pre("claude"), claudeContext, KEY),
      normalizeOperation(pre("codex"), codexContext, KEY),
    ]);

    expect(claude.requirements).toEqual(codex.requirements);
    expect(claude.risk).toBe(codex.risk);
    expect(claude.execution_boundary).toBe(codex.execution_boundary);
    expect(claude.digest).not.toBe(codex.digest);
  });

  it("catches permit aliasing by binding adapter identity while excluding hook versus execution stage", async () => {
    const codecs = await loadCodecs();
    const root = await mkdtemp(join(tmpdir(), "hook-contract-"));
    roots.push(root);
    const context = await normalizationContext("codex", root);
    const pre = codec(codecs, "codex").decode("PreToolUse", {
      ...fixtureJson("codex", "pre-tool-edit"),
      cwd: root,
      tool_input: { file_path: join(root, "src", "example.ts"), old_string: "one", new_string: "two" },
    }) as PreToolUseEvent;
    const hook = await normalizeOperation(pre, context, KEY);
    const execution = await normalizeOperation(pre, { ...context, evaluation_stage: "execution" }, KEY);
    const claude = await normalizeOperation({ ...pre, adapter: "claude" }, context, KEY);

    expect(hook.digest).toBe(execution.digest);
    expect(hook.digest).not.toBe(claude.digest);
  });

  it("catches unlock rewriting by delivering the exact native prompt bytes to submitUserPrompt", async () => {
    const codecs = await loadCodecs();
    for (const adapter of ["claude", "codex"] as const) {
      const raw = fixtureBytes(adapter, "user-prompt-submit");
      const native = JSON.parse(raw.toString("utf8")) as { prompt: string };
      const decoded = codec(codecs, adapter).decode("UserPromptSubmit", native);
      expect(decoded).toMatchObject({ prompt: native.prompt });
      expect(native.prompt).toBe(`/jhw:unlock ${REQUEST_ID}`);
    }
  });

  it("catches adapter prompt rewriting by delivering fixture bytes and whitespace/case sentinels unchanged to submitUserPrompt", async () => {
    const { runHookAdapter } = await loadAdapter();
    const received: GuardCommonEvent[] = [];
    const guard = {
      submitUserPrompt: async (event: unknown): Promise<GuardSideEventResult> => {
        received.push(event as GuardCommonEvent);
        return { status: "NO_STATE_CHANGE", event: "user_prompt_submit", summary: "Prompt recorded" };
      },
      evaluatePreTool: async (): Promise<GuardDecision> => ({
        decision: "DENY",
        code: "GUARD_PROTOCOL_MISMATCH",
        summary: "Unused prompt-port guard method",
      }),
      completePostTool: async (): Promise<GuardSideEventResult> => ({
        status: "NO_STATE_CHANGE",
        event: "post_tool_use",
        summary: "Unused prompt-port guard method",
      }),
    };
    const rawFixture = fixtureBytes("claude", "user-prompt-submit");
    const fixturePrompt = (JSON.parse(rawFixture.toString("utf8")) as { prompt: string }).prompt;
    const sentinel = " \t/JHW:Unlock req-018f21e0-7b2c-7a00-8000-000000000003  ";
    const rawSentinel = Buffer.from(JSON.stringify({
      ...fixtureJson("claude", "user-prompt-submit"),
      prompt: sentinel,
    }), "utf8");

    expect(await runHookAdapter(["--adapter", "claude", "--event", "UserPromptSubmit"], rawFixture, guard))
      .toMatchObject({ exitCode: 0, stderr: "" });
    expect(await runHookAdapter(["--adapter", "claude", "--event", "UserPromptSubmit"], rawSentinel, guard))
      .toMatchObject({ exitCode: 0, stderr: "" });
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({ event: "user_prompt_submit", prompt: fixturePrompt });
    expect(received[1]).toMatchObject({ event: "user_prompt_submit", prompt: sentinel });
    expect(fixturePrompt).toBe(`/jhw:unlock ${REQUEST_ID}`);
  });

  it("never takes the prompt from user_prompt, input, transcript, or assistant text", async () => {
    const codecs = await loadCodecs();
    const unlock = `/jhw:unlock ${REQUEST_ID}`;
    for (const adapter of ["claude", "codex"] as const) {
      const prompt = { ...fixtureJson(adapter, "user-prompt-submit"), prompt: "summarize the adapter contract" };
      const { prompt: _dropped, ...noPrompt } = prompt;
      const decode = (raw: unknown) => codec(codecs, adapter).decode("UserPromptSubmit", raw);
      expect(() => decode(noPrompt)).toThrow();
      for (const field of ["user_prompt", "input", "transcript", "assistant_text"]) {
        expect(() => decode({ ...noPrompt, [field]: unlock }), `${adapter} ${field} alone`).toThrow();
        if (adapter === "codex") expect(() => decode({ ...prompt, [field]: unlock }), field).toThrow();
        else expect(decode({ ...prompt, [field]: unlock }), field).toEqual(decode(prompt));
      }
    }
  });

  it("catches native deny sanitization that drops the one exact approval command", async () => {
    const codecs = await loadCodecs();
    const approval_command = `/jhw:unlock ${REQUEST_ID}`;
    for (const adapter of ["claude", "codex"] as const) {
      const rendered = JSON.stringify(codec(codecs, adapter).renderPreTool({
        decision: "PERMIT_REQUIRED",
        operation_id: "op-018f21e0-7b2c-7a00-8000-000000000004",
        request_id: REQUEST_ID,
        summary: "Modify the recorded contract fixture",
        approval_command,
        approval_expires_at: "2026-08-25T06:10:00.000Z",
      }));
      expect(NativeHookOutputSchema.safeParse(JSON.parse(rendered)).success).toBe(true);
      expect(rendered.split(approval_command)).toHaveLength(3);
    }
  });

  it("catches ALLOW rendering that reinstates a native permission override", async () => {
    const codecs = await loadCodecs();
    for (const adapter of ["claude", "codex"] as const) {
      expect(JSON.stringify(codec(codecs, adapter).renderPreTool({
        decision: "ALLOW",
        operation_id: "op-018f21e0-7b2c-7a00-8000-000000000004",
        summary: "Inspect adapter contract",
        execution_boundary: "hook",
      }))).not.toContain("permissionDecision");
    }
  });

  it("catches post-tool correlation loss by preserving the exact native tool_use_id", async () => {
    const codecs = await loadCodecs();
    for (const adapter of ["claude", "codex"] as const) {
      const native = fixtureJson(adapter, "post-tool-edit");
      const decoded = codec(codecs, adapter).decode("PostToolUse", native);
      expect(decoded).toMatchObject({ tool_use_id: native.tool_use_id });
    }
  });

  it("catches hostile fixture drift by failing closed for unknown events, event mismatch, missing prompts, unlock suffixes, malformed tool input, and protocol versions", async () => {
    const codecs = await loadCodecs();
    for (const adapter of ["claude", "codex"] as const) {
      const pre = fixtureJson(adapter, "pre-tool-edit");
      const prompt = fixtureJson(adapter, "user-prompt-submit");
      const eventUnknown = { ...pre, hook_event_name: "UnknownEvent" };
      const eventMismatch = { ...pre, hook_event_name: "PostToolUse" };
      const noPrompt = Object.fromEntries(Object.entries(prompt).filter(([key]) => key !== "prompt"));
      const extraUnlock = { ...prompt, prompt: `/jhw:unlock ${REQUEST_ID}\nextra` };
      const malformedTool = { ...pre, tool_input: undefined };
      const protocolVersion = { ...pre, protocol_version: 2 };
      // A native host never sends this field, so to the Claude codec it is one more unknown field.
      if (adapter === "claude") {
        expect(codecs.claudeHookCodec.decode("PreToolUse", protocolVersion))
          .toEqual(codecs.claudeHookCodec.decode("PreToolUse", pre));
      }
      for (const hostile of [
        eventUnknown, eventMismatch, noPrompt, malformedTool, ...(adapter === "codex" ? [protocolVersion] : []),
      ]) {
        expect(() => codec(codecs, adapter).decode(
          hostile === noPrompt ? "UserPromptSubmit" : "PreToolUse",
          hostile,
        )).toThrow();
      }
      const decoded = codec(codecs, adapter).decode("UserPromptSubmit", extraUnlock);
      expect(decoded.event === "user_prompt_submit" && parseGuardUnlockPrompt(decoded.prompt)).toEqual({ kind: "malformed" });
    }
  });

  it("catches approval-coordinate mutation by producing a distinct permit digest for changed cwd or file path", async () => {
    const codecs = await loadCodecs();
    const root = await mkdtemp(join(tmpdir(), "hook-contract-"));
    roots.push(root);
    const other = join(root, "other");
    await mkdir(other);
    const context = await normalizationContext("codex", root);
    const native = fixtureJson("codex", "pre-tool-edit");
    const operation = (cwd: string, filePath: string): PreToolUseEvent => codec(codecs, "codex").decode("PreToolUse", {
      ...native,
      cwd,
      tool_input: { file_path: filePath, old_string: "one", new_string: "two" },
    }) as PreToolUseEvent;
    const permitted = await normalizeOperation(operation(root, join(root, "src", "example.ts")), context, KEY);
    const movedCwd = await normalizeOperation(operation(other, join(root, "src", "example.ts")), context, KEY);
    const movedFile = await normalizeOperation(operation(root, join(root, "src", "other.ts")), context, KEY);

    expect(movedCwd.digest).not.toBe(permitted.digest);
    expect(movedFile.digest).not.toBe(permitted.digest);
  });

  it("catches undocumented adapter evidence by exporting the pinned versioned fixture axes", async () => {
    const { adapterContractResults } = await loadCodecs();
    expect(adapterContractResults).toEqual({
      claude: {
        contract_version: 1,
        adapter: "claude",
        native_version: "2.1.246",
        fixture_axes: { prompt_origin: true, pre_tool_block: true, post_tool_correlation: true, session_end_evidence: true },
      },
      codex: {
        contract_version: 1,
        adapter: "codex",
        native_version: "0.153.4",
        fixture_axes: { prompt_origin: true, pre_tool_block: true, post_tool_correlation: true, session_end_evidence: true },
      },
    });
  });
});
