import { describe, expect, it } from "vite-plus/test";

import { createExtensionHost } from "../../../../tests/harness/extension-host.js";
import backgroundTasks from "../index.js";

describe("background-tasks tool exposure", () => {
  it.each([
    ["tui", "direct"],
    ["rpc", "direct"],
    ["print", "hidden"],
    ["json", "hidden"],
  ] as const)("%s sessions get %s tools", async (mode, exposure) => {
    const host = createExtensionHost(backgroundTasks);
    await host.emitSessionStart(host.createContext({ mode }));

    try {
      const exposures = Object.fromEntries(
        [...host.getRegisteredTools().values()].map(({ definition }) => [
          definition.name,
          definition.exposure,
        ])
      );

      expect(exposures).toStrictEqual({
        task_inspect: exposure,
        task_list: exposure,
        task_start: exposure,
        task_stop: exposure,
      });
    } finally {
      await host.emitSessionShutdown();
    }
  });
});
