import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerTaskTools } from "./register.js";
import { TaskRuntime } from "./runtime.js";

export default function backgroundTasks(pi: ExtensionAPI): void {
  const runtime = new TaskRuntime(pi);
  registerTaskTools(pi, runtime);
  pi.registerCommand("tasks", {
    description:
      "List background tasks, or show one task's status and log tails",
    getArgumentCompletions: (prefix) => runtime.completions(prefix),
    handler: async (args, ctx) => {
      await runtime.command(args, ctx);
    },
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
      registerTaskTools(pi, runtime, "hidden");

      return;
    }

    runtime.startSession(ctx);
  });
  pi.on("agent_settled", (event) => {
    runtime.settled(event.aborted);
  });
  pi.on("ui_prompt_start", () => {
    runtime.prompt(true);
  });
  pi.on("ui_prompt_end", () => {
    runtime.prompt(false);
  });
  pi.on("session_tree", async (_event, ctx) => {
    await runtime.tree(ctx);
  });
  pi.on("session_shutdown", async () => {
    await runtime.shutdown();
  });
}
