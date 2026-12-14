import { randomUUID } from "node:crypto";

import { clampThinkingLevel, contentText } from "@earendil-works/pi-ai";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionContext,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";

import type { RecapConfig } from "./config.js";
import { errorText, normalizeRecap } from "./conversation.js";
import type { Recap } from "./entry.js";
import { addUsage, emptyUsage, RECAP_USAGE_KIND } from "./metrics.js";

export const RECAP_REQUEST_TIMEOUT_MS = 30_000;

const requestRecap = async (
  ctx: ExtensionContext,
  config: RecapConfig,
  prompt: string,
  parentSignal: AbortSignal
): Promise<AssistantMessage> => {
  const deadline = new AbortController();
  const signal = AbortSignal.any([parentSignal, deadline.signal]);
  const settled = new AbortController();

  const timeout = setTimeout(() => {
    deadline.abort(new Error("Recap request timed out"));
  }, RECAP_REQUEST_TIMEOUT_MS);

  try {
    const model = ctx.modelRegistry.find(
      config.model.provider,
      config.model.id
    );

    if (model === undefined) {
      throw new Error(
        `Model ${config.model.provider}/${config.model.id} was not found by Pi`
      );
    }

    const message: UserMessage = {
      content: [{ text: prompt, type: "text" }],
      role: "user",
      timestamp: Date.now(),
    };

    const level = clampThinkingLevel(model, config.thinking);

    const aborted = Promise.withResolvers<never>();

    if (signal.aborted) {
      aborted.reject(signal.reason);
    }

    signal.addEventListener(
      "abort",
      () => {
        aborted.reject(signal.reason);
      },
      {
        once: true,
        signal: settled.signal,
      }
    );

    return await Promise.race([
      ctx.modelRegistry
        .streamSimple(
          model,
          { messages: [message] },
          {
            cacheRetention: "none",
            sessionId: randomUUID(),
            signal,
            ...(level === "off" ? {} : { reasoning: level }),
          }
        )
        .result(),
      aborted.promise,
    ]);
  } finally {
    clearTimeout(timeout);
    settled.abort();
  }
};

const recapFromResponse = (response: AssistantMessage): Recap => {
  const usage = emptyUsage();
  addUsage(usage, response.usage);

  if (response.stopReason !== "stop") {
    return {
      status: "failed",
      error: errorText(
        response.errorMessage ??
          `Recap model stopped with ${response.stopReason}`
      ),
      usage,
    };
  }

  const text = normalizeRecap(contentText(response.content));

  return text === undefined
    ? { status: "failed", error: "Recap model returned no text", usage }
    : { status: "ready", text, usage };
};

export const generateRecap = async (
  ctx: ExtensionContext,
  config: RecapConfig,
  prompt: string,
  parentSignal: AbortSignal
): Promise<{ recap: Recap; sessionUsage?: UsageRecord }> => {
  try {
    const response = await requestRecap(ctx, config, prompt, parentSignal);

    return {
      recap: recapFromResponse(response),
      sessionUsage: {
        kind: RECAP_USAGE_KIND,
        provider: response.provider,
        model: response.responseModel ?? response.model,
        usage: response.usage,
      },
    };
  } catch (error) {
    return { recap: { status: "failed", error: errorText(error) } };
  }
};
