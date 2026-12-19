import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerGeneratedProviders, registerEndpointCommand } from "./src/command.js";
import { setQueueSessionMetadata } from "./src/queue-runtime.js";
import { registerRequestLimitHandlers } from "./src/request-limits-runtime.js";

export default async function bpxEndpoints(pi: ExtensionAPI): Promise<void> {
  const startupState = await registerGeneratedProviders(pi);
  registerEndpointCommand(pi);
  registerRequestLimitHandlers(pi);
  pi.on("session_start", async (_event, ctx) => {
    try {
      const sessionManager = ctx.sessionManager as { getSessionId?: () => string; getCwd?: () => string } | undefined;
      setQueueSessionMetadata({ sessionId: sessionManager?.getSessionId?.(), cwd: sessionManager?.getCwd?.() ?? process.cwd() });
    } catch {
      // session metadata is optional context for queue diagnostics
    }
    if (startupState.staleProfileReminderCount > 0 && startupState.managed.value?.settings?.staleReminder !== false) {
      const days = startupState.managed.value?.settings?.staleReminderDays ?? 7;
      const count = startupState.staleProfileReminderCount;
      const noun = count === 1 ? "1 Endpoint has" : `${count} Endpoints have`;
      ctx.ui.notify(`${noun} not been refreshed for over ${days} days. Consider /endpoints refresh.`, "info");
    }
    for (const issue of startupState.issues) {
      if (issue.code === "custom_parse_failed" || issue.code === "generated_parse_failed" || issue.code === "config_parse_failed" || issue.code.startsWith("queue_") || issue.code === "scheduler_unavailable") {
        ctx.ui.notify(`bpx-endpoints: ${issue.message}`, issue.level === "error" ? "error" : "warning");
      }
    }
  });
}
