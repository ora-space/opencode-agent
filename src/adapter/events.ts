import type { OpenCodeApi, OpenCodeEvent } from "./opencode2/api.ts";
import { logger } from "../services/log.ts";

const log = logger("events");

/** Marks the moment the stream came back after a drop; whatever happened meanwhile was not seen. */
export type Reconnected = { readonly type: "adapter.reconnected" };

export type HubEvent = OpenCodeEvent | Reconnected;

/** What {@link EventFeed.next} returns to a reader that {@link EventFeed.wake} interrupted. */
export const WAKE = Symbol("wake");

/** How long the first reconnect waits; each further one doubles it, up to the cap. */
const RETRY_BASE_MS = 100;
const RETRY_CAP_MS = 2_000;

/**
 * One event stream from the server, shared by everything in the adapter.
 *
 * OpenCode's stream does not replay what it missed, so a single long-lived subscription that
 * reconnects on its own is both cheaper and easier to reason about than one per caller: every
 * reader sees the same events in the same order, and a drop is announced to all of them at once
 * with {@link Reconnected} so each can reconcile what it was waiting for.
 */
export class EventHub {
  readonly #api: OpenCodeApi;
  readonly #listeners = new Set<(event: HubEvent) => void>();
  readonly #abort = new AbortController();
  #connected = false;
  #everConnected = false;
  #waiters: Array<() => void> = [];
  #loop: Promise<void> | undefined;

  constructor(api: OpenCodeApi) {
    this.#api = api;
  }

  /** Starts reading; resolves once the stream is connected the first time. */
  start(): Promise<void> {
    this.#loop ??= this.#run();
    return this.ready();
  }

  /** Stops reading for good; every open feed ends. */
  async stop(): Promise<void> {
    this.#abort.abort();
    for (const waiter of this.#waiters) waiter();
    this.#waiters = [];
    await this.#loop;
  }

  get stopped(): boolean {
    return this.#abort.signal.aborted;
  }

  /** Resolves when the stream is connected, at once if it already is. */
  ready(): Promise<void> {
    if (this.#connected || this.stopped) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  /** Calls `listener` with every event, synchronously and in order; returns the unsubscribe. */
  listen(listener: (event: HubEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Opens a buffered feed that sees every event from this moment on.
   *
   * Registration is synchronous, so an event caused by a request sent after this call returns
   * is never missed while the stream is connected.
   */
  feed(): EventFeed {
    const feed = new EventFeed(() => unsubscribe());
    const unsubscribe = this.listen((event) => feed.push(event));
    if (this.stopped) feed.close();
    else this.#abort.signal.addEventListener("abort", () => feed.close());
    return feed;
  }

  async #run(): Promise<void> {
    let attempt = 0;
    while (!this.stopped) {
      try {
        for await (const event of this.#api.events(this.#abort.signal)) {
          if (event.type === "server.connected") {
            attempt = 0;
            this.#connected = true;
            for (const waiter of this.#waiters) waiter();
            this.#waiters = [];
            if (this.#everConnected) {
              this.#dispatch({ type: "adapter.reconnected" });
            }
            this.#everConnected = true;
            continue;
          }
          this.#dispatch(event);
        }
      } catch (error) {
        if (!this.stopped) {
          log.warn("the OpenCode event stream failed; reconnecting", { error });
        }
      }
      this.#connected = false;
      if (this.stopped) break;
      await delay(Math.min(RETRY_BASE_MS * 2 ** attempt++, RETRY_CAP_MS));
    }
  }

  #dispatch(event: HubEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        log.warn("an event listener failed", {
          context: { type: event.type },
          error,
        });
      }
    }
  }
}

/** A queue of hub events for one reader, read with {@link EventFeed.next}. */
export class EventFeed {
  readonly #release: () => void;
  readonly #queue: HubEvent[] = [];
  #waiting: ((event: HubEvent | typeof WAKE | undefined) => void) | undefined;
  #closed = false;

  constructor(release: () => void) {
    this.#release = release;
  }

  push(event: HubEvent): void {
    if (this.#closed) return;
    const waiting = this.#waiting;
    if (waiting) {
      this.#waiting = undefined;
      waiting(event);
    } else {
      this.#queue.push(event);
    }
  }

  /**
   * The next event; `undefined` once the feed closed and its queue is drained, or {@link WAKE}
   * when another reader asked this one to look up without consuming an event.
   */
  next(): Promise<HubEvent | typeof WAKE | undefined> {
    const queued = this.#queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.#closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      this.#waiting = resolve;
    });
  }

  /** Makes a pending {@link next} return {@link WAKE}; queued events stay for the next read. */
  wake(): void {
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.(WAKE);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#release();
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.(undefined);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}
