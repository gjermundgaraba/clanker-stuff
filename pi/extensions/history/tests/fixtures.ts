import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import type { createExtensionHost } from "../../../tests/harness/extension-host.js";
import {
  createCustomUiDriver,
  createIdentityEditorTheme,
  createKeybindings,
  createMockTui,
} from "../../../tests/harness/tui.js";

export const userEntry = (
  id: string,
  parentId: string | null,
  text: string,
  timestamp: number
): SessionEntry => ({
  id,
  message: { content: text, role: "user", timestamp },
  parentId,
  timestamp: new Date(timestamp).toISOString(),
  type: "message",
});

export const nonPromptEntries = (
  parentId: string | null,
  timestamp: number
): SessionEntry[] => [
  {
    id: "assistant",
    message: fauxAssistantMessage("non-prompt assistant content", {
      timestamp,
    }),
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    type: "message",
  },
  {
    id: "tool",
    message: {
      content: [{ text: "non-prompt tool content", type: "text" }],
      isError: false,
      role: "toolResult",
      timestamp: timestamp + 1,
      toolCallId: "call",
      toolName: "test",
    },
    parentId: "assistant",
    timestamp: new Date(timestamp + 1).toISOString(),
    type: "message",
  },
  {
    id: "custom",
    message: {
      content: "non-prompt custom content",
      customType: "test",
      display: true,
      role: "custom",
      timestamp: timestamp + 2,
    },
    parentId: "tool",
    timestamp: new Date(timestamp + 2).toISOString(),
    type: "message",
  },
];

const editorTheme = createIdentityEditorTheme();

export const createEditor = (host: ReturnType<typeof createExtensionHost>) => {
  const factory = host.getEditorFactory();

  if (!factory) {
    throw new Error("Expected a history editor factory");
  }

  const editor = factory(createMockTui(), editorTheme, createKeybindings());
  editor.render(80);

  return editor;
};

export const search = async (
  host: ReturnType<typeof createExtensionHost>,
  keys: string[],
  onAfterCapture?: () => Promise<void>
) => {
  const driver = createCustomUiDriver({
    captureRender: "after",
    keybindings: createKeybindings({
      "tui.input.submit": ["enter"],
      "tui.select.cancel": ["escape"],
      "tui.select.up": ["up"],
    }),
    keys,
    ...(onAfterCapture === undefined ? {} : { onAfterCapture }),
  });

  await host.runShortcut(
    "ctrl+r",
    host.createContext({ ui: { custom: driver.custom } })
  );

  return driver.getLastRender() ?? "";
};
