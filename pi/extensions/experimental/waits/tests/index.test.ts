import { describe, expect, it } from "vite-plus/test";

import { createExtensionHost } from "../../../../tests/harness/extension-host.js";
import waits from "../index.js";

describe("waits tool exposure", () => {
  it.each([
    ["tui", "direct"],
    ["rpc", "direct"],
    ["print", "hidden"],
    ["json", "hidden"],
  ] as const)("%s sessions get %s tools", async (mode, exposure) => {
    const host = createExtensionHost(waits);
    await host.emitSessionStart(host.createContext({ mode }));

    try {
      const exposures = Object.fromEntries(
        [...host.getRegisteredTools().values()].map(({ definition }) => [
          definition.name,
          definition.exposure,
        ])
      );

      expect(exposures).toStrictEqual({
        wait_cancel: exposure,
        wait_list: exposure,
        wait_start: exposure,
      });
    } finally {
      await host.emitSessionShutdown();
    }
  });
});
