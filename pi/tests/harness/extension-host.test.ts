import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type {
  EntryRenderer,
  ExtensionAPI,
  InputEvent,
  MarkdownTransformer,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolDefinition,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createExtensionHost,
  normalizedSystemPromptOptions,
} from "./extension-host.js";
import { createCustomUiDriver } from "./tui.js";

const LegacyToolArgumentsSchema = Type.Object({
  legacy: Type.Optional(Type.String()),
});

const setupHost = () =>
  createExtensionHost((pi: ExtensionAPI) => {
    pi.registerCommand("test-command", {
      description: "Test command",
      handler: async (_args, ctx) => {
        ctx.ui.setWidget("status", ["command ran"]);
        ctx.ui.notify("command complete", "info");

        await Promise.resolve();
      },
    });

    pi.registerTool({
      description: "Tool for tests",
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        await Promise.resolve();
        ctx.ui.notify(`tool:${params.value}`, "info");

        return {
          content: [{ text: params.value, type: "text" }],
          details: { echoed: params.value },
        };
      },
      label: "Test tool",
      name: "test-tool",
      parameters: Type.Object({ value: Type.String() }),
    });

    pi.on("session_start", (_event, ctx) => {
      pi.appendEntry("started");
      ctx.ui.notify("started", "info");
    });

    pi.on("session_tree", (_event, ctx) => {
      ctx.ui.setWidget("tree", [ctx.sessionManager.getLeafId() ?? "none"]);
    });

    pi.on("session_shutdown", (_event, ctx) => {
      ctx.ui.notify("stopped", "warning");
    });

    pi.on("input", async (event, ctx) => {
      ctx.ui.setWidget("input", [event.text]);

      if (event.text === "custom") {
        const result = await ctx.ui.custom<string>(
          (_tui, _theme, _keybindings, done) => {
            setTimeout(() => {
              done("from-done");
            }, 0);

            return {
              invalidate: () => undefined,
              render() {
                return ["custom-flow"];
              },
            };
          }
        );

        return {
          action: "transform",
          text: `${event.text}:${result}`,
        };
      }

      return {
        action: "transform",
        text: `${event.text}:transformed`,
      };
    });

    pi.on("turn_end", (_event, ctx) => {
      ctx.ui.notify("turn ended", "info");
    });
  });

describe("extension-host harness", () => {
  it("copies hidden tools and model identity into mutable prompt options", () => {
    expect(
      normalizedSystemPromptOptions({ cwd: process.cwd() }).hiddenTools
    ).toStrictEqual([]);

    const hiddenTools = ["read", "bash"];
    const model = { id: "model", name: "Model", provider: "test" };

    const options = normalizedSystemPromptOptions({
      cwd: process.cwd(),
      hiddenTools,
      model,
    });

    expect(options.model).toStrictEqual(model);
    expect(options.model).not.toBe(model);

    expect(options.hiddenTools).toStrictEqual(["read", "bash"]);
    options.hiddenTools.push("write");
    expect(hiddenTools).toStrictEqual(["read", "bash"]);
  });

  it("supplies turn boundary defaults and preserves explicit boundary fields", async () => {
    const seen: TurnEndEvent[] = [];

    const host = createExtensionHost((pi) => {
      pi.on("turn_end", (event) => {
        seen.push(event);
      });
    });

    await host.emitTurnEnd();
    expect(seen[0]).toMatchObject({
      context: { canContinue: false, pendingMessages: [] },
      continue: false,
      entries: [],
      outcome: "completed",
      type: "turn_end",
    });

    const overrides: Partial<TurnEndEvent> = {
      continue: true,
      entries: [{ type: "custom", customType: "test" }],
      messageEntryId: "persisted-assistant",
      outcome: "aborted",
      toolResultEntryIds: ["persisted-result"],
    };

    await host.emitTurnEnd(overrides);
    expect(seen[1]).toMatchObject(overrides);
  });

  it("preserves input metadata and image updates through ordered transforms", async () => {
    const seen: InputEvent[] = [];

    const images = [
      { type: "image" as const, data: "original", mimeType: "image/png" },
    ];

    const replacement = [
      { type: "image" as const, data: "replacement", mimeType: "image/png" },
    ];

    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.on("input", () => ({ action: "transform", text: "first" }));
      pi.on("input", (event) => {
        seen.push(event);

        return { action: "transform", images: replacement, text: "second" };
      });
      pi.on("input", (event) => {
        seen.push(event);

        return { action: "handled" };
      });
      pi.on("input", () => {
        throw new Error("handled input continued");
      });
    });

    const event: InputEvent = {
      images,
      source: "extension",
      streamingBehavior: "followUp",
      text: "original",
      type: "input",
    };

    await expect(host.emitInput(event)).resolves.toStrictEqual({
      action: "handled",
    });
    expect(seen).toStrictEqual([
      { ...event, text: "first" },
      { ...event, images: replacement, text: "second" },
    ]);
    expect(event.text).toBe("original");
  });

  it("rejects input handler failures without continuing the chain", async () => {
    const later = vi.fn<() => void>();

    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.on("input", () => {
        throw new Error("input failed");
      });
      pi.on("input", later);
    });

    await expect(
      host.emitInput({ source: "interactive", text: "test", type: "input" })
    ).rejects.toThrow("input failed");
    expect(later).not.toHaveBeenCalled();
  });

  it("awaits async extension factories before running commands", async () => {
    const host = createExtensionHost(async (pi: ExtensionAPI) => {
      await Promise.resolve();
      pi.registerCommand("async-command", {
        description: "Async command",
        handler: async (_args, ctx) => {
          ctx.ui.notify("async command ran", "info");

          await Promise.resolve();
        },
      });
    });

    await host.runCommand("async-command");

    expect(host.getNotifications()).toContainEqual({
      message: "async command ran",
      type: "info",
    });
  });

  it("tracks the thinking level set through the extension API", async () => {
    let extensionApi!: ExtensionAPI;

    const host = createExtensionHost((pi: ExtensionAPI) => {
      extensionApi = pi;
    });

    await host.ready;

    expect(extensionApi.getThinkingLevel()).toBe("off");
    extensionApi.setThinkingLevel("max");
    expect(host.getThinkingLevel()).toBe("max");
  });

  it("defaults lifecycle helper reasons and preserves explicit overrides", async () => {
    const sessionStarts: SessionStartEvent[] = [];
    const sessionShutdowns: SessionShutdownEvent[] = [];

    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.on("session_start", (event) => {
        sessionStarts.push(event);
      });
      pi.on("session_shutdown", (event) => {
        sessionShutdowns.push(event);
      });
    });

    const ctx = host.createContext();

    await host.emitSessionStart(ctx);
    await host.emitSessionShutdown(ctx);
    await host.emitSessionStart(ctx, "resume");
    await host.emitSessionShutdown(ctx, "reload");

    expect(sessionStarts).toStrictEqual([
      { reason: "startup", type: "session_start" },
      { reason: "resume", type: "session_start" },
    ]);
    expect(sessionShutdowns).toStrictEqual([
      { reason: "quit", type: "session_shutdown" },
      { reason: "reload", type: "session_shutdown" },
    ]);
  });

  it("rejects strict sampling on a schema Pi cannot make strict", async () => {
    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.registerTool({
        name: "union_tool",
        label: "Union",
        description: "Accepts one of two object shapes",
        parameters: Type.Union([
          Type.Object({ left: Type.String() }),
          Type.Object({ right: Type.String() }),
        ]),
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        execute: async () => ({ content: [], details: undefined }),
      });
    });

    await expect(host.ready).rejects.toThrow(
      "Tool union_tool requests strict sampling with an unrepresentable schema"
    );
  });

  it("registers commands and tools and can run them", async () => {
    const host = setupHost();
    await host.ready;

    expect([...host.getRegisteredCommands().keys()]).toStrictEqual([
      "test-command",
    ]);
    expect([...host.getRegisteredTools().keys()]).toStrictEqual(["test-tool"]);

    await host.runCommand("test-command");
    const toolResult = await host.runTool("test-tool", { value: "echo" });

    expect(host.getWidget("status")).toBe("command ran");
    expect(toolResult).toMatchObject({ details: { echoed: "echo" } });
    expect(host.getNotifications()).toContainEqual({
      message: "tool:echo",
      type: "info",
    });
  });

  it("uses loaded extension registration state for renderers, providers, and flags", async () => {
    const entryRenderer = vi.fn<EntryRenderer>();

    const markdownTransformer = vi.fn<MarkdownTransformer>(
      (markdown: string) => markdown
    );

    const nativeProvider = {
      ...fauxProvider().provider,
      id: "native-test",
    };

    const configuredProvider = { name: "Configured test" };
    let defaultFlag: boolean | string | undefined;

    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.registerEntryRenderer("test-entry", entryRenderer);
      pi.registerMarkdownTransformer(markdownTransformer);
      pi.registerProvider(nativeProvider);
      pi.registerProvider("configured-test", configuredProvider);
      pi.registerFlag("default-on", {
        default: true,
        type: "boolean",
      });
      defaultFlag = pi.getFlag("default-on");
    });

    await host.ready;

    expect(defaultFlag).toBeTruthy();
    expect(host.getEntryRenderer("test-entry")).toBe(entryRenderer);
    expect(host.getMarkdownTransformer()).toBe(markdownTransformer);
    expect(host.getRegisteredNativeProviders().get("native-test")).toBe(
      nativeProvider
    );
    expect(host.getRegisteredProviderConfigs().get("configured-test")).toBe(
      configuredProvider
    );
  });

  it("keeps post-load tool registration in the loaded extension", async () => {
    let api: ExtensionAPI | undefined;

    const host = createExtensionHost((pi: ExtensionAPI) => {
      api = pi;
    });

    await host.ready;

    const outputSchema = Type.Object({ status: Type.String() });
    api?.registerTool({
      description: "Late tool",
      async execute() {
        await Promise.resolve();

        return {
          content: [{ text: "late", type: "text" }],
          details: {},
          structuredContent: { status: "late" },
        };
      },
      label: "Late tool",
      name: "late-tool",
      outputSchema,
      parameters: Type.Object({}),
    });

    expect(host.getRegisteredTools().has("late-tool")).toBeTruthy();
    expect(host.getActiveTools()).toContain("late-tool");
    expect(
      api?.getAllTools().find((tool) => tool.name === "late-tool")?.outputSchema
    ).toStrictEqual(outputSchema);
  });

  it("surfaces extension loader errors through ready", async () => {
    const host = createExtensionHost(() => {
      throw new Error("factory failed");
    });

    await expect(host.ready).rejects.toThrow("factory failed");
  });

  it.each([
    { name: "new-tool", allTools: ["read"], expected: ["read", "new-tool"] },
    {
      name: "known-tool",
      allTools: ["read", "known-tool"],
      expected: ["read"],
    },
  ])(
    "activates $name only if it was not previously registered",
    async ({ name, allTools, expected }) => {
      const host = createExtensionHost(
        (pi: ExtensionAPI) => {
          pi.registerTool({
            description: "Tool activation fixture",
            execute: async () => ({ content: [], details: {} }),
            label: name,
            name,
            parameters: Type.Object({}),
          });
        },
        { activeTools: ["read"], allTools }
      );

      await host.ready;

      expect(host.getActiveTools()).toStrictEqual(expected);
    }
  );

  it("applies prepareArguments before execute", async () => {
    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.registerTool({
        description: "Tool for tests",
        async execute(_toolCallId, params) {
          await Promise.resolve();

          return {
            content: [{ text: params.value, type: "text" }],
            details: { echoed: params.value },
          };
        },
        label: "Test tool",
        name: "test-tool",
        parameters: Type.Object({ value: Type.String() }),
        prepareArguments(args) {
          const legacy = Value.Parse(LegacyToolArgumentsSchema, args);

          return {
            value: legacy.legacy ?? "",
          };
        },
      });
    });

    const result = await host.runTool("test-tool", {
      legacy: "echo",
    });

    expect(result).toMatchObject({ details: { echoed: "echo" } });
  });

  it("rejects prepareArguments output that is not a JSON object", async () => {
    const execute = vi.fn<ToolDefinition["execute"]>();

    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.registerTool({
        description: "Tool for tests",
        execute,
        label: "Test tool",
        name: "test-tool",
        parameters: Type.Object({ value: Type.Unknown() }),
        prepareArguments: () => ({ value: new Date(0) }),
      });
    });

    await expect(host.runTool("test-tool", {})).rejects.toThrow(
      'prepareArguments for tool "test-tool" returned { value: 1970-01-01T00:00:00.000Z }, not a JSON object'
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("validates tool arguments before execute", async () => {
    const execute = vi.fn<ToolDefinition["execute"]>();

    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.registerTool({
        description: "Tool for tests",
        execute,
        label: "Test tool",
        name: "test-tool",
        parameters: Type.Object({ value: Type.String() }),
      });
    });

    await expect(host.runTool("test-tool", {})).rejects.toThrow(
      'Validation failed for tool "test-tool"'
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("passes Pi's coerced and null-normalized arguments to execute without mutating input", async () => {
    const host = createExtensionHost((pi) => {
      pi.registerTool({
        name: "normalize",
        label: "Normalize",
        description: "Argument normalization fixture",
        parameters: Type.Object({
          count: Type.Number(),
          label: Type.Optional(Type.String()),
          nullable: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        }),
        async execute(_toolCallId, params) {
          return { content: [], details: params };
        },
      });
    });

    const input = { count: "2", label: null, nullable: null };
    const result = await host.runTool("normalize", input);

    expect(result.details).toStrictEqual({ count: 2, nullable: null });
    expect(input).toStrictEqual({ count: "2", label: null, nullable: null });
  });

  it("passes explicit tool execution options through runTool", async () => {
    const { signal } = new AbortController();
    const onUpdate = vi.fn<() => void>();

    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.registerTool({
        description: "Tool for tests",
        async execute(toolCallId, params, currentSignal, currentOnUpdate) {
          await Promise.resolve();
          currentOnUpdate?.({
            content: [{ text: "partial", type: "text" }],
            details: {},
          });

          return {
            content: [{ text: params.value, type: "text" }],
            details: {
              signalMatches: currentSignal === signal,
              toolCallId,
            },
          };
        },
        label: "Test tool",
        name: "test-tool",
        parameters: Type.Object({ value: Type.String() }),
      });
    });

    const result = await host.runTool(
      "test-tool",
      { value: "echo" },
      {
        ctx: host.createToolContext(),
        onUpdate,
        signal,
        toolCallId: "tool-call-123",
      }
    );

    expect(onUpdate).toHaveBeenCalledWith({
      content: [{ text: "partial", type: "text" }],
      details: {},
    });
    expect(result).toMatchObject({
      details: {
        signalMatches: true,
        toolCallId: "tool-call-123",
      },
    });
  });

  it("emits lifecycle, input, and turn events", async () => {
    const host = setupHost();
    const ctx = host.createContext();

    await host.emitSessionStart(ctx);
    const leaf = host.getLeafId();
    expect(leaf).toBeTruthy();
    await host.emitSessionTree(ctx);

    const result = await host.emitInput(
      {
        source: "interactive",
        text: "hello",
        type: "input",
      },
      ctx
    );

    await host.emitTurnEnd(undefined, ctx);
    await host.emitSessionShutdown(ctx);

    expect(result).toStrictEqual({
      action: "transform",
      text: "hello:transformed",
    });
    expect(host.getWidget("tree")).toBe(leaf);
    expect(host.getWidget("input")).toBe("hello");
    expect(host.getNotifications()).toStrictEqual(
      expect.arrayContaining([
        { message: "started", type: "info" },
        { message: "turn ended", type: "info" },
        { message: "stopped", type: "warning" },
      ])
    );
  });

  it("supports explicit custom ui overrides", async () => {
    const host = setupHost();

    const customUi = createCustomUiDriver({
      captureRender: "after",
    });

    const ctx = host.createContext({
      ui: {
        custom: customUi.custom,
      },
    });

    const result = await host.emitInput(
      {
        source: "interactive",
        text: "custom",
        type: "input",
      },
      ctx
    );

    expect(result).toStrictEqual({
      action: "transform",
      text: "custom:from-done",
    });
    expect(customUi.getLastRender()).toContain("custom-flow");
  });

  it("does not mount a custom component after synchronous completion", async () => {
    const onComponent = vi.fn<() => void>();
    const onHandle = vi.fn<() => void>();

    const customUi = createCustomUiDriver({
      captureRender: "after",
      onComponent,
    });

    await customUi.custom(
      (_tui, _theme, _keybindings, done) => {
        done(null);

        return {
          invalidate() {},
          render: () => ["closed"],
        };
      },
      { onHandle, overlay: true }
    );

    expect(onComponent).not.toHaveBeenCalled();
    expect(onHandle).not.toHaveBeenCalled();
    expect(customUi.getLastRender()).toBeUndefined();
  });

  it("supports terminal input listeners", async () => {
    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.on("session_start", (_event, ctx) => {
        ctx.ui.onTerminalInput((data) => {
          ctx.ui.notify(`terminal:${data}`, "info");
        });
      });
    });

    await host.emitSessionStart();
    host.terminalInput("x");

    expect(host.getNotifications()).toContainEqual({
      message: "terminal:x",
      type: "info",
    });
  });

  it("requires tests to provide ui.custom explicitly", async () => {
    const host = createExtensionHost((pi: ExtensionAPI) => {
      pi.on("input", async (_event, ctx) => ({
        action: "transform",
        text: await ctx.ui.custom<string>(
          (_tui, _theme, _keybindings, _done) => ({
            invalidate: () => undefined,
            render() {
              return ["picker"];
            },
          })
        ),
      }));
    });

    await expect(
      host.emitInput({
        source: "interactive",
        text: "ignored",
        type: "input",
      })
    ).rejects.toThrow(
      "Tests using ui.custom must provide ctx.ui.custom explicitly"
    );
  });

  it("throws when running an unregistered command", async () => {
    const host = setupHost();

    await expect(host.runCommand("missing-command")).rejects.toThrow(
      "Extension command not registered: missing-command"
    );
  });

  it("throws when running an unregistered tool", async () => {
    const host = setupHost();

    await expect(host.runTool("missing-tool", {})).rejects.toThrow(
      "Extension tool not registered: missing-tool"
    );
  });

  it("records extension usage on the active branch without adding model messages", async () => {
    const { model, provider, usage } = fauxAssistantMessage("done");

    const record = {
      kind: "subagent",
      model,
      note: "explorer",
      provider,
      usage,
    };

    const host = createExtensionHost((pi) => {
      pi.on("session_start", () => {
        pi.appendEntry("state", { active: true });
        pi.appendUsage(record);
      });
    });

    const { sessionManager } = host.createContext();
    await host.emitSessionStart();
    const [state, cost] = host.getAppendedEntries();
    expect(cost).toMatchObject({
      ...record,
      parentId: state?.id,
      type: "usage",
    });
    expect(sessionManager.getBranch()).toStrictEqual([state, cost]);
    expect(sessionManager.buildSessionProjection().messages).toStrictEqual([]);
  });

  it("maintains in-memory session tree state and active tools", async () => {
    const host = createExtensionHost(
      (pi: ExtensionAPI) => {
        pi.registerCommand("append", {
          handler: async (_args, _ctx) => {
            pi.appendEntry("state", { active: true });

            await Promise.resolve();
          },
        });
      },
      {
        activeTools: ["read", "write"],
        entries: [
          {
            id: "root",
            message: {
              content: "root",
              role: "user",
              timestamp: 0,
            },
            parentId: null,
            timestamp: new Date(0).toISOString(),
            type: "message",
          },
        ],
        leafId: "root",
      }
    );

    await host.runCommand("append");

    const [appendedEntry] = host.getAppendedEntries();
    expect(appendedEntry).toMatchObject({
      customType: "state",
      data: { active: true },
      parentId: "root",
    });
    expect(host.getLeafId()).toBe(appendedEntry?.id);

    const ctx = host.createContext();
    expect(ctx.sessionManager.getBranch()).toStrictEqual([
      expect.objectContaining({ id: "root" }),
      expect.objectContaining({ id: appendedEntry?.id }),
    ]);

    host.setActiveTools(["bash"]);
    expect(host.getActiveTools()).toStrictEqual(["bash"]);
  });
});
