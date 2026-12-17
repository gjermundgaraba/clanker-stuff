import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vite-plus/test";

import { historyItemFromEntry } from "../history.js";
import { nonPromptEntries, userEntry } from "./fixtures.js";

const skillBlock = (name: string) =>
  `<skill name="${name}" location="/skills/${name}/SKILL.md">\nReferences are relative to /skills/${name}.\n\n# ${name}\nInstructions.\n</skill>`;

describe("prompt history", () => {
  it("extracts only user prompts and bash commands from session entries", () => {
    const entries: SessionEntry[] = [
      userEntry("prompt", null, " Build Release ", 100),
      {
        id: "bash",
        message: {
          cancelled: false,
          command: "pnpm test",
          excludeFromContext: true,
          exitCode: 0,
          output: "",
          role: "bashExecution",
          timestamp: 200,
          truncated: false,
        },
        parentId: "prompt",
        timestamp: new Date(200).toISOString(),
        type: "message",
      },
      ...nonPromptEntries("bash", 400),
    ];

    expect(entries.map(historyItemFromEntry)).toStrictEqual([
      { text: "Build Release", timestamp: 100 },
      { text: "!!pnpm test", timestamp: 200 },
      undefined,
      undefined,
      undefined,
    ]);
  });

  it.each([
    [skillBlock("pdf"), "/skill:pdf"],
    [
      `${skillBlock("pdf")}\n\nuse [$alias](skill:///skills/pdf/SKILL.md)`,
      "use [$alias](skill:///skills/pdf/SKILL.md)",
    ],
    [
      `${skillBlock("pdf")}\n\nuse [$pdf](plugin://pdf)`,
      "/skill:pdf use [$pdf](plugin://pdf)",
    ],
    [
      `${skillBlock("pdf")}\n\nextract report.pdf`,
      "/skill:pdf extract report.pdf",
    ],
    [
      `${skillBlock("pdf")}\n\nextract it as $pdf says`,
      "extract it as $pdf says",
    ],
    [`${skillBlock("a, b")}\n\nuse $a and $b`, "use $a and $b"],
    [`${skillBlock("a, b")}\n\nuse $a and $bee`, "/skill:a, b use $a and $bee"],
    [
      `${skillBlock("repo:pdf-tools_2")}\n\nuse $repo:pdf-tools_2:`,
      "use $repo:pdf-tools_2:",
    ],
    [`${skillBlock("pdf")}\n\nuse $pdf-tools`, "/skill:pdf use $pdf-tools"],
  ])(
    "recovers the typed prompt from an expanded skill: %#",
    (content, typed) => {
      expect(
        historyItemFromEntry(userEntry("skill", null, content, 100))
      ).toStrictEqual({
        text: typed,
        timestamp: 100,
      });
    }
  );

  it.each([
    { role: "user", content: 123, timestamp: 2 },
    { role: "user", content: [null], timestamp: 2 },
    { role: "user", content: [{ type: "text", text: 123 }], timestamp: 2 },
    { role: "user", content: "text", timestamp: "invalid" },
    { role: "bashExecution", command: 123, timestamp: 2 },
    {
      role: "bashExecution",
      command: "ls",
      excludeFromContext: "true",
      timestamp: 2,
    },
    { role: "assistant", content: "not a prompt", timestamp: 2 },
  ])("skips unsupported or malformed messages: %j", (message) => {
    expect(historyItemFromEntry({ message })).toBeUndefined();
  });

  it.each([
    [0, { text: "prompt", timestamp: 0 }],
    [undefined, { text: "prompt", timestamp: 200 }],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
  ])(
    "uses the entry timestamp only when the message timestamp is absent: %s",
    (timestamp, expected) => {
      expect(
        historyItemFromEntry({
          message: { role: "user", content: "prompt", timestamp },
          timestamp: new Date(200).toISOString(),
        })
      ).toStrictEqual(expected);
    }
  );

  it("skips invalid entries while preserving multiline text and timestamp fallback", () => {
    const prompt = {
      type: "message",
      timestamp: new Date(200).toISOString(),
      message: {
        role: "user",
        content: [
          { type: "text", text: "first\n" },
          { type: "image", data: "image" },
          { type: "text", text: "second" },
        ],
      },
    };

    const lines = [
      null,
      "",
      { timestamp: new Date(200).toISOString() },
      prompt,
      {
        type: "message",
        message: { role: "user", content: "no timestamp" },
      },
      userEntry("blank", null, "  ", 100),
    ];

    expect(
      lines.flatMap((entry) => {
        const item = historyItemFromEntry(entry);

        return item === undefined ? [] : [item];
      })
    ).toStrictEqual([{ text: "first\nsecond", timestamp: 200 }]);
  });
});
