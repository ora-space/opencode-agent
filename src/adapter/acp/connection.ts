import type { JsonValue } from "@ora-space/plugin-sdk";
import { logger } from "../../services/log.ts";
import { type JsonObject, RequestError, type RequestId } from "./rpc.ts";

const log = logger("acp-connection");

/** Delivers one frame to the client; resolves once the host accepted it. */
export type FrameSink = (frame: JsonValue) => Promise<void>;

/** Prefix of the ids this adapter gives its own requests, so they cannot collide with the client's. */
const OUTBOUND_ID_PREFIX = "ora-opencode-";

/**
 * The agent side of one ACP connection: every frame this adapter sends goes through here.
 *
 * Frames leave in the order they are queued, whatever their kind, because ACP relies on that
 * order: a tool call must reach the client before the prompt response that ends its turn.
 */
export class AcpConnection {
  readonly #sink: FrameSink;
  #outbox: Promise<void> = Promise.resolve();
  #nextId = 1;
  readonly #pending = new Map<
    string,
    { resolve: (value: JsonValue) => void; reject: (error: unknown) => void }
  >();

  constructor(sink: FrameSink) {
    this.#sink = sink;
  }

  /** Sends a `session/update`; the update must be one of the variants ACP v1 defines. */
  sessionUpdate(sessionId: string, update: JsonObject): Promise<void> {
    return this.#send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  }

  /** Answers one client request with its result. */
  respond(id: RequestId, result: JsonValue): Promise<void> {
    return this.#send({ jsonrpc: "2.0", id, result });
  }

  /** Answers one client request with an error. */
  fail(id: RequestId, error: RequestError): Promise<void> {
    return this.#send({
      jsonrpc: "2.0",
      id,
      error: {
        code: error.code,
        message: error.message,
        ...(error.data === undefined ? {} : { data: error.data }),
      },
    });
  }

  /**
   * Sends a request to the client and resolves with its result.
   *
   * A client error rejects with a {@link RequestError}; a connection that closes first rejects
   * every request still waiting, so no caller hangs on an answer that cannot come.
   */
  request(method: string, params: JsonObject): Promise<JsonValue> {
    const id = `${OUTBOUND_ID_PREFIX}${this.#nextId++}`;
    const answer = Promise.withResolvers<JsonValue>();
    this.#pending.set(id, answer);
    this.#send({ jsonrpc: "2.0", id, method, params }).catch((error) => {
      this.#pending.delete(id);
      answer.reject(error);
    });
    return answer.promise;
  }

  /** Routes a response frame to the request it answers; reports whether it was one of ours. */
  settle(
    id: RequestId,
    result: JsonValue | undefined,
    error: JsonValue | undefined,
  ): boolean {
    const key = String(id);
    const pending = this.#pending.get(key);
    if (pending === undefined) return false;
    this.#pending.delete(key);
    if (error !== undefined && error !== null) {
      const fields = typeof error === "object" && !Array.isArray(error)
        ? error
        : {};
      pending.reject(
        new RequestError(
          typeof fields.code === "number" ? fields.code : -32603,
          typeof fields.message === "string"
            ? fields.message
            : "request failed",
        ),
      );
    } else {
      pending.resolve(result ?? null);
    }
    return true;
  }

  /** Fails every request still waiting for the client; used when the connection goes away. */
  close(): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const request of pending) {
      request.reject(new Error("the ACP connection closed"));
    }
  }

  /** Resolves once every frame queued so far has been handed to the host. */
  flushed(): Promise<void> {
    return this.#outbox;
  }

  #send(frame: JsonObject): Promise<void> {
    const sent = this.#outbox.then(() => this.#sink(frame));
    // A failed send must not stall the frames queued behind it; the caller still sees the error.
    this.#outbox = sent.catch((error) => {
      log.warn("failed to send an ACP frame to the host", { error });
    });
    return sent;
  }
}
