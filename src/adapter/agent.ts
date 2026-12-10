import type { JsonValue } from "@ora-space/plugin-sdk";
import type { OpenCodeApi } from "./opencode2/api.ts";
import { AcpConnection, type FrameSink } from "./acp/connection.ts";
import { decodeFrame, RequestError } from "./acp/rpc.ts";
import { Catalogs, type ModelFilter } from "./catalog.ts";
import { EventHub } from "./events.ts";
import { Sessions } from "./sessions.ts";
import { Turns } from "./turn.ts";
import { AcpService } from "./service.ts";
import type { ReadText } from "./acp/diffs.ts";
import { logger } from "../services/log.ts";

const log = logger("acp-agent");

export interface AgentOptions {
  /** The version `initialize` reports. */
  readonly version: string;
  /** Narrows the models a session may pick; a platform route keeps only its frozen model. */
  readonly modelFilter?: ModelFilter;
  /** Reads files for diff previews; injected by tests. */
  readonly read?: ReadText;
}

/**
 * The ACP agent this plugin is: it reads client frames, answers them from OpenCode's API, and
 * sends what OpenCode does back as ACP frames.
 *
 * One instance serves one ACP connection. Requests run concurrently, as ACP allows: a prompt runs
 * for minutes while the client cancels it, changes the model or opens other sessions.
 */
export class OpenCodeAcpAgent {
  readonly #hub: EventHub;
  readonly #connection: AcpConnection;
  readonly #catalogs: Catalogs;
  readonly #sessions: Sessions;
  readonly #turns: Turns;
  readonly #service: AcpService;
  readonly #releaseCatalog: () => void;

  constructor(api: OpenCodeApi, sink: FrameSink, options: AgentOptions) {
    this.#hub = new EventHub(api);
    this.#connection = new AcpConnection(sink);
    this.#catalogs = new Catalogs(api, options.modelFilter);
    this.#releaseCatalog = this.#hub.listen((event) => {
      if (event.type !== "adapter.reconnected") this.#catalogs.observe(event);
    });
    this.#sessions = new Sessions(
      api,
      this.#connection,
      this.#catalogs,
      (listener) => this.#hub.listen(listener),
    );
    this.#turns = new Turns({
      api,
      connection: this.#connection,
      sessions: this.#sessions,
      catalogs: this.#catalogs,
      hub: this.#hub,
      read: options.read,
    });
    this.#service = new AcpService({
      api,
      catalogs: this.#catalogs,
      sessions: this.#sessions,
      turns: this.#turns,
      version: options.version,
    });
  }

  /** The workspace catalogs this agent reads, shared with discovery while the server runs. */
  get catalogs(): Catalogs {
    return this.#catalogs;
  }

  /** Connects to the server's event stream; resolves once it is live. */
  start(): Promise<void> {
    return this.#hub.start();
  }

  /** Stops every turn and the event stream; waiting client requests are failed. */
  async stop(): Promise<void> {
    this.#turns.dispose();
    this.#sessions.dispose();
    this.#releaseCatalog();
    this.#connection.close();
    await this.#hub.stop();
  }

  /** Resolves once every frame sent so far was handed to the host. */
  flushed(): Promise<void> {
    return this.#connection.flushed();
  }

  /**
   * Accepts one frame from the client.
   *
   * It returns at once: a request is answered when its handler finishes, so a long prompt never
   * holds up the cancel or the permission answer that follows it.
   */
  receive(frame: JsonValue): void {
    const decoded = decodeFrame(frame);
    switch (decoded.kind) {
      case "request":
        void this.#serve(decoded.id, decoded.method, decoded.params);
        return;
      case "notification":
        this.#service.notify(decoded.method, decoded.params);
        return;
      case "response":
        if (
          !this.#connection.settle(decoded.id, decoded.result, decoded.error)
        ) {
          log.debug("dropped a response to no pending request", {
            context: { id: decoded.id },
          });
        }
        return;
      case "invalid":
        log.warn("dropped a frame that is not JSON-RPC 2.0");
        return;
    }
  }

  async #serve(
    id: string | number,
    method: string,
    params: Parameters<AcpService["handle"]>[1],
  ): Promise<void> {
    let handled;
    try {
      handled = await this.#service.handle(method, params);
    } catch (error) {
      const failure = error instanceof RequestError
        ? error
        : RequestError.internal("Internal error");
      await this.#connection.fail(id, failure).catch(() => {});
      return;
    }
    await this.#connection.respond(id, handled.result).catch(() => {});
    if (handled.after) {
      await handled.after().catch((error) =>
        log.warn("a follow-up update failed", { context: { method }, error })
      );
    }
  }
}
