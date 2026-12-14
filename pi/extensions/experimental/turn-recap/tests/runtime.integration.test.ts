import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { createAgentSessionHarness } from "../../../../tests/harness/agent-session.js";
import type { AgentSessionHarnessOptions } from "../../../../tests/harness/agent-session.js";
import { createExtensionHost } from "../../../../tests/harness/extension-host.js";
import { toolRenderContext } from "../../../../tests/harness/tool-rendering.js";
import {
  createIdentityTheme,
  createMockTui,
} from "../../../../tests/harness/tui.js";
import { ENTRY_TYPE, SnapshotSchema } from "../entry.js";
import extension from "../index.js";
import { collectMetrics } from "../metrics.js";
import { createRecapConfigFile, sampleUsage } from "./fixtures.js";

const setup = async (
  extra: ExtensionFactory[] = [],
  settings: AgentSessionHarnessOptions["settings"] = {}
) => {
  const { directory, configPath } = await createRecapConfigFile();
  await rm(configPath);
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  let component: Component | undefined;
  const { ui } = createExtensionHost(() => {}).createContext();

  const uiContext = {
    ...ui,
    setWidget: ((key, content) => {
      if (key === "turn-recap") {
        component =
          typeof content === "function"
            ? content(createMockTui(), createIdentityTheme())
            : undefined;
      }
    }) satisfies typeof ui.setWidget,
  };

  const harness = await createAgentSessionHarness({
    mode: "tui",
    uiContext,
    extensionFactories: [extension, ...extra],
    settings: {
      compaction: { enabled: false },
      retry: { enabled: false },
      ...settings,
    },
    tools: [
      {
        name: "probe",
        label: "Probe",
        description: "Test tool",
        parameters: Type.Object({}),
        execute: async () => ({
          content: [{ type: "text", text: "ok" }],
          details: {},
          usage: sampleUsage(),
        }),
      },
    ],
  });

  onTestFinished(async () => {
    await harness.session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    harness.cleanup();
  });

  const snapshots = () =>
    harness.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "custom" &&
        entry.customType === ENTRY_TYPE &&
        Value.Check(SnapshotSchema, entry.data)
          ? [entry.data]
          : []
      );

  const card = () => {
    const entry = harness.sessionManager
      .getBranch()
      .findLast(
        (item) => item.type === "custom" && item.customType === ENTRY_TYPE
      );

    const renderer =
      harness.session.extensionRunner.getEntryRenderer(ENTRY_TYPE);

    return entry?.type === "custom" && renderer
      ? (renderer(
          entry,
          { ...toolRenderContext(), expanded: false },
          createIdentityTheme()
        )
          ?.render(120)
          .join("\n") ?? "")
      : "";
  };

  return {
    ...harness,
    snapshots,
    card,
    render: () => component?.render(120).join("\n") ?? "",
  };
};

describe("real Pi run boundaries", () => {
  it("adds the recap's tokens to Pi session totals once without a second assistant turn", async () => {
    const { directory } = await createRecapConfigFile();
    vi.stubEnv("PI_CODING_AGENT_DIR", directory);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const env = await createAgentSessionHarness({
      extensionFactories: [extension],
      models: [{ id: "main" }, { id: "small" }],
      provider: "cheap",
    });

    onTestFinished(async () => {
      await env.session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
      env.cleanup();
    });

    const response = Promise.withResolvers<AssistantMessage>();
    env.setResponses([
      fauxAssistantMessage("Answer"),
      async () => await response.promise,
    ]);
    await env.prompt("Work");
    const before = env.session.getSessionStats();
    response.resolve(fauxAssistantMessage("Recap"));
    await vi.waitFor(() => {
      expect(env.session.getSessionStats().tokens.total).toBeGreaterThan(
        before.tokens.total
      );
    });

    const after = env.session.getSessionStats();

    const entries = env.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "usage");

    expect(after.assistantMessages).toBe(1);
    expect(entries).toMatchObject([
      {
        provider: "cheap",
        model: "small",
        usage: { totalTokens: after.tokens.total - before.tokens.total },
      },
    ]);
  });

  it("aggregates tool batches and queued continuations into one card, then resets for the next run", async () => {
    let queued = false;

    const env = await setup([
      (pi) => {
        pi.on("agent_end", () => {
          if (!queued) {
            queued = true;
            pi.sendUserMessage("Follow up", { deliverAs: "followUp" });
          }
        });
      },
    ]);

    env.setResponses([
      fauxAssistantMessage([fauxToolCall("probe", {})]),
      fauxAssistantMessage("First answer"),
      fauxAssistantMessage("Follow-up answer"),
      fauxAssistantMessage("Next run"),
    ]);
    await env.prompt("Work");
    expect(env.snapshots()).toHaveLength(1);
    expect(env.snapshots()[0]).toMatchObject({
      outcome: "completed",
      metrics: { responses: 3, toolCalls: 1 },
    });
    expect(env.snapshots()[0]?.metrics.usage).toStrictEqual(
      collectMetrics(env.sessionManager.getBranch()).usage
    );
    expect(env.card()).toContain("Completed");
    expect(env.render()).toBe("");
    const firstLeaf = env.sessionManager.getLeafId();

    if (firstLeaf === null || firstLeaf === "") {
      throw new Error("Missing card");
    }

    await env.prompt("Again");
    expect(env.snapshots()).toHaveLength(2);
    expect(env.snapshots()[1]?.metrics.responses).toBe(1);
    expect(env.snapshots()[1]?.metrics.toolCalls).toBe(0);
    await env.session.reload();
    expect(env.card()).toContain("0 tools");
    await env.session.navigateTree(firstLeaf);
    expect(env.card()).toContain("1 tool ·");
    expect(env.snapshots()).toHaveLength(1);
    expect(env.messages().some((message) => message.role === "custom")).toBe(
      false
    );
  });

  it("shows tool and token data before a long-running tool finishes", async () => {
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();

    const env = await setup([
      (pi) => {
        pi.on("tool_call", async () => {
          entered.resolve(undefined);
          await release.promise;
        });
      },
    ]);

    env.setResponses([
      fauxAssistantMessage([fauxToolCall("probe", {})]),
      fauxAssistantMessage("Done"),
    ]);
    const running = env.prompt("Work");
    await entered.promise;

    try {
      expect(env.render()).toContain("elapsed ·");
      expect(env.render()).toContain("1 tool ·");
      expect(env.render()).toContain("processed");
      expect(env.snapshots()).toHaveLength(0);
    } finally {
      release.resolve(undefined);
      await running;
    }
  });

  it("records a real user abort and stops the active card", async () => {
    const entered = Promise.withResolvers<undefined>();
    const env = await setup();
    env.setResponses([
      async (_context, options) => {
        const signal = options?.signal;

        if (!signal) {
          throw new Error("Missing signal");
        }

        const aborted = Promise.withResolvers<AssistantMessage>();

        signal.addEventListener(
          "abort",
          () => {
            aborted.resolve(
              fauxAssistantMessage("", { stopReason: "aborted" })
            );
          },
          { once: true }
        );
        entered.resolve(undefined);

        return await aborted.promise;
      },
    ]);
    const running = env.prompt("Wait");
    await entered.promise;
    await env.session.abort();
    await running;
    expect(env.snapshots()).toHaveLength(1);
    expect(env.snapshots()[0]?.outcome).toBe("aborted");
    expect(env.card()).toContain("Aborted");
    expect(env.render()).toBe("");
  });

  it("keeps one snapshot across automatic error recovery", async () => {
    const env = await setup([], {
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    });

    env.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "overloaded",
      }),
      fauxAssistantMessage("Recovered"),
    ]);
    await env.prompt("Retry");
    expect(env.eventsOfType("agent_start")).toHaveLength(2);
    expect(env.snapshots()).toHaveLength(1);
    expect(env.snapshots()[0]).toMatchObject({
      outcome: "completed",
      metrics: { responses: 2 },
    });
  });

  it("records an abort during the retry delay, after the last turn failed", async () => {
    const env = await setup([], {
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 60_000 },
    });

    const waiting = Promise.withResolvers<undefined>();

    const unsubscribe = env.session.subscribe((event) => {
      if (event.type === "auto_retry_start") {
        waiting.resolve(undefined);
      }
    });

    onTestFinished(unsubscribe);
    env.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "overloaded",
      }),
    ]);
    const running = env.prompt("Retry");
    await waiting.promise;
    await env.session.abort();
    await running;
    expect(env.snapshots()).toHaveLength(1);
    expect(env.snapshots()[0]?.outcome).toBe("aborted");
  });

  it("records the time Pi measured for responses and tools", async () => {
    const env = await setup([
      (pi) => {
        pi.registerTool({
          name: "slow",
          label: "Slow",
          description: "Test tool",
          parameters: Type.Object({}),
          execute: async () => {
            await delay(40);

            return { content: [{ type: "text", text: "ok" }], details: {} };
          },
        });
      },
    ]);

    env.setResponses([
      async () => {
        await delay(40);

        return fauxAssistantMessage([fauxToolCall("slow", {})]);
      },
      fauxAssistantMessage("Done"),
    ]);
    await env.prompt("Work");
    const metrics = env.snapshots()[0]?.metrics;
    expect(metrics?.modelMs).toBeGreaterThanOrEqual(35);
    expect(metrics?.toolMs).toBeGreaterThanOrEqual(35);
    expect(
      (metrics?.modelMs ?? 0) + (metrics?.toolMs ?? 0)
    ).toBeLessThanOrEqual(env.snapshots()[0]?.wallMs ?? 0);
  });

  it("does not freeze the card at an actionable boundary that requests continuation", async () => {
    let continued = false;

    const env = await setup([
      (pi) => {
        pi.on("agent_before_settle", (event) => {
          if (continued) {
            return;
          }

          continued = true;

          return {
            continue: true,
            entries: [
              ...event.entries,
              {
                type: "custom_message",
                customType: "test-continuation",
                content: "Check once more",
                display: false,
              },
            ],
          };
        });
      },
    ]);

    env.setResponses([
      fauxAssistantMessage("First"),
      fauxAssistantMessage("Final"),
    ]);
    await env.prompt("Work");
    expect(env.snapshots()).toHaveLength(1);
    expect(env.snapshots()[0]?.metrics.responses).toBe(2);
  });

  it.each(["error", "aborted"] as const)(
    "records a provider %s outcome",
    async (stopReason) => {
      const env = await setup();
      env.setResponses([
        fauxAssistantMessage("", { stopReason, errorMessage: "Stopped" }),
      ]);
      await env.prompt("Fail");
      expect(env.snapshots()).toHaveLength(1);
      expect(env.snapshots()[0]?.outcome).toBe(stopReason);
      expect(env.card()).toContain(
        stopReason === "error" ? "Failed" : "Aborted"
      );
    }
  );
});
