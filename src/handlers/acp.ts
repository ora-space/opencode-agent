import type { JsonValue } from "@ora-space/plugin-sdk";
import type { OpenCodeClient } from "../services/opencode-client.ts";
import { logger } from "../services/log.ts";

const log = logger("acp");

/**
 * Serves the `agent/acp` notification by handing one host frame to the SDK-driven ACP agent.
 *
 * The agent answers requests asynchronously, so a long prompt never holds up the cancel or the
 * permission answer behind it.
 *
 * A frame that arrives while the CLI is down is dropped with a warning rather than throwing:
 * notifications have no response channel, so the host would never see the error, and failing the
 * handler cannot recover the frame either.
 */
export function forwardAcpFrame(
  client: OpenCodeClient,
  frame: JsonValue,
): Promise<void> | void {
  if (!client.running) {
    log.warn("dropping host ACP frame: the OpenCode agent is not running", {
      context: summarize(frame),
    });
    return;
  }
  log.trace("host ACP frame handed to the agent", {
    context: summarize(frame),
  });
  return client.writeAcp(frame);
}

/** The envelope fields of one frame that are safe to log: never its params or result. */
function summarize(frame: JsonValue): Record<string, unknown> {
  if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
    return { shape: typeof frame };
  }
  return {
    method: typeof frame.method === "string" ? frame.method : undefined,
    id: typeof frame.id === "string" || typeof frame.id === "number"
      ? frame.id
      : undefined,
  };
}
