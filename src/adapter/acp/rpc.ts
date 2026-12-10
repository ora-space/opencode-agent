import type { JsonValue } from "@ora-space/plugin-sdk";

/** A JSON object as it travels in an ACP frame. */
export type JsonObject = { [key: string]: JsonValue };

/** The JSON-RPC id of a request, in either spelling the protocol allows. */
export type RequestId = string | number;

/** JSON-RPC and ACP error codes this adapter answers with. */
export const ErrorCode = {
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** ACP: the agent needs the user to authenticate before it can continue. */
  authRequired: -32000,
} as const;

/**
 * A failure a handler reports to the ACP client as a JSON-RPC error.
 *
 * The message is what the client shows; it must never carry a secret, so handlers build it from
 * values this adapter owns rather than from text a provider returned.
 */
export class RequestError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: JsonObject,
  ) {
    super(message);
  }

  static invalidParams(message: string, data?: JsonObject): RequestError {
    return new RequestError(ErrorCode.invalidParams, message, data);
  }

  static internal(message: string, data?: JsonObject): RequestError {
    return new RequestError(ErrorCode.internalError, message, data);
  }

  static methodNotFound(method: string): RequestError {
    return new RequestError(
      ErrorCode.methodNotFound,
      `${method} is not served`,
    );
  }

  static authRequired(): RequestError {
    return new RequestError(
      ErrorCode.authRequired,
      "provider authentication required",
    );
  }

  /**
   * The id rides in `data`, not the message: Ora recognises a dropped provider session by this
   * exact text and restores the session before its next prompt.
   */
  static sessionNotFound(sessionId: string): RequestError {
    return RequestError.invalidParams("session not found", { sessionId });
  }
}

/** One frame read from the client, classified by its JSON-RPC shape. */
export type Frame =
  | { kind: "request"; id: RequestId; method: string; params: JsonObject }
  | { kind: "notification"; method: string; params: JsonObject }
  | { kind: "response"; id: RequestId; result?: JsonValue; error?: JsonValue }
  | { kind: "invalid" };

/** Classifies one inbound frame; anything that is not JSON-RPC 2.0 comes back `invalid`. */
export function decodeFrame(frame: JsonValue): Frame {
  if (!isObject(frame)) return { kind: "invalid" };
  const id = frame.id;
  const hasId = typeof id === "string" || typeof id === "number";
  if (typeof frame.method === "string") {
    const params = isObject(frame.params) ? frame.params : {};
    return hasId
      ? { kind: "request", id, method: frame.method, params }
      : { kind: "notification", method: frame.method, params };
  }
  if (hasId && ("result" in frame || "error" in frame)) {
    return { kind: "response", id, result: frame.result, error: frame.error };
  }
  return { kind: "invalid" };
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a string field, treating every other type as absent. */
export function stringField(
  value: JsonObject,
  key: string,
): string | undefined {
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

/** Drops `undefined` fields so a frame carries only what was set; JSON has no undefined. */
export function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as T;
}
