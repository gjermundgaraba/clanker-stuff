import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vite-plus/test";

import { forkHistory } from "../history.js";

const assistant = (text: string, stopReason: "stop" | "toolUse" = "stop") =>
  fauxAssistantMessage(
    [
      fauxThinking("private"),
      fauxText(text),
      fauxToolCall("read", { path: "secret" }),
    ],
    { responseId: "parent-response", stopReason }
  );

const user = (text: string): Message => ({
  content: text,
  role: "user",
  timestamp: Date.now(),
});

describe(forkHistory, () => {
  it("keeps user messages and final assistant text across the full projection", () => {
    const session = SessionManager.inMemory();
    session.appendMessage(user("old"));
    session.appendMessage(assistant("old answer"));
    session.appendMessage(user("new"));
    session.appendMessage(assistant("unfinished", "toolUse"));
    session.appendMessage({
      role: "toolResult",
      toolCallId: "read-result",
      toolName: "read",
      content: [{ type: "text", text: "evidence only in the tool result" }],
      isError: false,
      timestamp: Date.now(),
    });
    session.appendMessage(assistant("final"));

    const history = forkHistory(session, "all");
    expect(forkHistory(session, "none")).toStrictEqual([]);
    expect(history.map(({ role }) => role)).toStrictEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(history[3]).not.toHaveProperty("responseId");
    expect(history[3]).toHaveProperty("usage.cost.total", 0);
    expect(history.map(({ content }) => content)).toStrictEqual([
      "old",
      [{ type: "text", text: "old answer" }],
      "new",
      [{ type: "text", text: "final" }],
    ]);
  });

  it("carries compacted context into full forks", () => {
    const session = SessionManager.inMemory();
    session.appendMessage(user("old"));
    const kept = session.appendMessage(user("recent"));
    session.appendCompaction("Earlier decisions", kept, 100);

    const history = forkHistory(session, "all");

    expect(history.map((message) => message.role)).toStrictEqual([
      "user",
      "user",
    ]);
    expect(history[0]?.content).toBe(
      "Previous conversation summary:\nEarlier decisions"
    );
    expect(history[1]?.content).toBe("recent");
  });

  it("forks edited context without resurrecting omitted history", () => {
    const session = SessionManager.inMemory();
    const old = session.appendMessage(user("original request"));
    const abandoned = session.appendMessage(assistant("abandoned answer"));
    session.appendMessage(user("recent request"));
    session.appendContextEdit(old, { content: "corrected request" });
    session.appendContextEdit(abandoned, null);

    const history = forkHistory(session, "all");

    expect(history.map(({ content }) => content)).toStrictEqual([
      "corrected request",
      "recent request",
    ]);
    expect(session.getEntry(abandoned)).toHaveProperty(
      "message.content.1.text",
      "abandoned answer"
    );

    session.branch(abandoned);
    expect(forkHistory(session, "all")).toHaveLength(2);
  });

  it("forks only the summary after retain-none compaction", () => {
    const session = SessionManager.inMemory();
    session.appendMessage(user("old request"));
    session.appendCompaction("all earlier decisions", null, 100);

    expect(forkHistory(session, "all")).toMatchObject([
      {
        content: "Previous conversation summary:\nall earlier decisions",
        role: "user",
      },
    ]);
  });
});
