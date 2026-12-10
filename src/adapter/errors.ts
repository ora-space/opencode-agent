// Adapted from OpenCode's `packages/cli/src/acp/client.ts` (MIT, see NOTICE.md in src/adapter).
import { isObject, RequestError } from "./acp/rpc.ts";
import { CatalogNotReadyError } from "./catalog.ts";
import { logger } from "../services/log.ts";

const log = logger("acp-errors");

/**
 * Turns whatever a handler threw into the JSON-RPC error the client receives.
 *
 * The published client throws the server's typed errors as plain objects tagged with `_tag`, and
 * its own transport failures as `ClientError`. Only failures the client can act on keep their own
 * message; everything else becomes a generic internal error, so no provider text reaches the client
 * unless the guard in front of this adapter has seen it.
 */
export function classify(error: unknown): RequestError {
  if (error instanceof RequestError) return error;
  if (error instanceof CatalogNotReadyError) {
    return RequestError.internal(error.message, {
      errorName: "CatalogNotReady",
    });
  }
  if (error instanceof Error && error.name === "ClientError") {
    return RequestError.internal("OpenCode server is unavailable", {
      errorName: "ServerUnavailable",
    });
  }
  if (isObject(error) && typeof error._tag === "string") {
    const message = typeof error.message === "string" ? error.message : "";
    switch (error._tag) {
      case "SessionNotFoundError":
        return RequestError.sessionNotFound(
          typeof error.sessionID === "string" ? error.sessionID : "",
        );
      case "InvalidRequestError":
        return RequestError.invalidParams(
          message || "invalid request",
          typeof error.field === "string" ? { field: error.field } : undefined,
        );
      case "InvalidCursorError":
        return RequestError.invalidParams(message || "invalid cursor", {
          field: "cursor",
        });
      case "CommandNotFoundError":
        return RequestError.invalidParams(message || "command not found", {
          field: "prompt",
        });
      // The message is the command's own, such as its usage, so the client shows it.
      case "CommandExecutionError":
        return RequestError.internal(message || "command failed", {
          errorName: "CommandExecutionError",
        });
      case "SessionBusyError":
        return RequestError.internal("Session is busy", {
          errorName: "SessionBusy",
        });
      case "UnauthorizedError":
        return RequestError.authRequired();
    }
    log.warn("OpenCode request failed", { context: { tag: error._tag } });
    return RequestError.internal("OpenCode request failed", {
      errorName: error._tag,
    });
  }
  log.error("unexpected failure while serving an ACP request", { error });
  return RequestError.internal("Internal error", {
    errorName: error instanceof Error ? error.name : "Error",
  });
}
