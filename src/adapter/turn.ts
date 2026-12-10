// Adapted from OpenCode's `packages/cli/src/acp/turn.ts` (MIT, see NOTICE.md in src/adapter).
import type { OpenCodeApi, OpenCodeEvent } from "./opencode2/api.ts";
import type { AcpConnection } from "./acp/connection.ts";
import { isObject, type JsonObject, RequestError } from "./acp/rpc.ts";
import { InvalidPromptError } from "./acp/content.ts";
import {
  readFromDisk,
  type ReadText,
  withCompletedDiffs,
} from "./acp/diffs.ts";
import { type Catalogs, findModel } from "./catalog.ts";
import { currentModel } from "./config-option.ts";
import { type EventFeed, type EventHub, WAKE } from "./events.ts";
import { permissionDecision, permissionRequest } from "./permission.ts";
import { type PreparedPrompt, preparePrompt } from "./prompt.ts";
import type { Attached, Sessions } from "./sessions.ts";
import {
  abandon,
  awaitingSubagents,
  fold,
  initialTurnState,
  type Output,
  pending,
  promptResponse,
  type Terminal,
  totalTokens,
  type TurnContext,
  turnFailure,
  type TurnState,
} from "./translate.ts";
import { logger } from "../services/log.ts";

const log = logger("turn");

/**
 * How long a cancelled turn waits for the server to confirm the interrupt before answering anyway.
 *
 * Ora gives a cancelled prompt five seconds to answer before it gives up on the session, and the
 * interrupt request itself is bounded by {@link INTERRUPT_TIMEOUT_MS}, so the two together stay
 * inside that window.
 */
export const CANCEL_DRAIN_MS = 3_000;
/** How long a turn waits for OpenCode to wake a parent whose subagent just finished. */
export const SUBAGENT_WAKE_MS = 5000;
export const INTERRUPT_TIMEOUT_MS = 1_000;

/** What the model is told when it asked the user a question this client cannot show. */
const UNSHOWN_QUESTION =
  "The question couldn't be shown to the user in this client. Continue without an answer: make reasonable assumptions and state them, or ask the user in your reply if you can't proceed.";

/** One prompt in flight on a session. */
type Turn = {
  readonly attached: Attached;
  readonly ctx: TurnContext;
  state: TurnState;
  feed: EventFeed | undefined;
  /** Permission and form asks run one at a time, in the order the server raised them. */
  asks: Promise<void>;
  readonly settled: Map<string, () => void>;
  readonly cancelled: PromiseWithResolvers<void>;
  isCancelled: boolean;
  /** Set when the turn stops reading; the reader then returns at its next look. */
  stopReading: boolean;
};

/** Work that outlived its turn and is still being followed for the client. */
type Background = { state: TurnState; stop: () => void };

/** A turn's outcome before it becomes the prompt's answer. */
type Settled = { terminal: Terminal } | { error: unknown };

export interface TurnDependencies {
  readonly api: OpenCodeApi;
  readonly connection: AcpConnection;
  readonly sessions: Sessions;
  readonly catalogs: Catalogs;
  readonly hub: EventHub;
  readonly read?: ReadText;
}

/**
 * Runs prompts: one turn per session at a time, each reading the shared event stream from the
 * moment before its prompt is sent until the server reports the execution over.
 */
export class Turns {
  readonly #deps: TurnDependencies;
  readonly #active = new Map<string, Turn>();
  readonly #background = new Map<string, Background>();

  constructor(deps: TurnDependencies) {
    this.#deps = deps;
  }

  /** Serves `session/prompt`; resolves with its result, or rejects with its JSON-RPC error. */
  async prompt(params: JsonObject): Promise<JsonObject> {
    const sessionId = typeof params.sessionId === "string"
      ? params.sessionId
      : "";
    const attached = this.#deps.sessions.require(sessionId);
    if (this.#active.has(sessionId)) {
      throw RequestError.internal(
        `Session already has an active ACP prompt: ${sessionId}`,
      );
    }
    // Registered before the first await, so a cancel that arrives during setup still applies.
    const turn: Turn = {
      attached,
      ctx: { sessionID: attached.id, cwd: attached.cwd },
      state: initialTurnState,
      feed: undefined,
      asks: Promise.resolve(),
      settled: new Map(),
      cancelled: Promise.withResolvers<void>(),
      isCancelled: false,
      stopReading: false,
    };
    this.#active.set(sessionId, turn);
    try {
      return await this.#run(turn, params);
    } finally {
      if (this.#active.get(sessionId) === turn) this.#active.delete(sessionId);
    }
  }

  /** Serves `session/cancel`: the prompt then answers `cancelled`. */
  cancel(sessionId: string): void {
    const turn = this.#active.get(sessionId);
    if (turn === undefined || turn.isCancelled) return;
    turn.isCancelled = true;
    turn.cancelled.resolve();
  }

  /**
   * Stops whatever the session is doing before it is closed: its turn, if one is running, and
   * otherwise any work the server is still doing for it.
   */
  async close(sessionId: string): Promise<void> {
    this.#background.get(sessionId)?.stop();
    if (this.#active.has(sessionId)) {
      this.cancel(sessionId);
      return;
    }
    await this.#interrupt(sessionId);
  }

  /** Stops every turn and follower; used when the connection goes away. */
  dispose(): void {
    for (const sessionId of this.#active.keys()) this.cancel(sessionId);
    for (const background of this.#background.values()) background.stop();
  }

  async #run(turn: Turn, params: JsonObject): Promise<JsonObject> {
    const { catalogs, hub, sessions } = this.#deps;
    const attached = turn.attached;
    await sessions.restoreMcp(attached);
    let prepared: PreparedPrompt;
    try {
      prepared = await preparePrompt(
        await catalogs.get(attached.cwd),
        Array.isArray(params.prompt) ? params.prompt : [],
      );
    } catch (error) {
      if (error instanceof InvalidPromptError) {
        throw RequestError.invalidParams(error.message, { field: "prompt" });
      }
      throw error;
    }
    const ctx: TurnContext = { ...turn.ctx, start: prepared.start };
    Object.assign(turn, { ctx });
    // Subagents and shells a previous turn left running carry over, so their ends are still seen.
    const previous = this.#background.get(attached.id);
    if (previous !== undefined) {
      previous.stop();
      turn.state = {
        ...initialTurnState,
        children: previous.state.children,
        openChildren: previous.state.openChildren,
        shells: previous.state.shells,
      };
    }
    if (turn.isCancelled) {
      return promptResponse(turn.state, attached.id, "interrupted");
    }
    await hub.ready();
    turn.feed = hub.feed();
    const settled = await this.#execute(turn, prepared);
    this.#handoff(turn, settled);
    if ("error" in settled) throw mapFailure(settled.error);
    const failure = settled.terminal === "interrupted"
      ? undefined
      : turnFailure(turn.state);
    if (failure !== undefined) {
      if (failure.type === "provider.auth") throw RequestError.authRequired();
      throw RequestError.internal(failure.message || "OpenCode prompt failed", {
        errorName: failure.type,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
        ...(failure.retryAfterMs !== undefined
          ? { retryAfterMs: failure.retryAfterMs }
          : {}),
      });
    }
    await this.#sendUsage(turn);
    return promptResponse(
      turn.state,
      attached.id,
      turn.isCancelled ? "interrupted" : settled.terminal,
    );
  }

  /** Sends the prompt and reads its events until the execution ends or the turn is cancelled. */
  async #execute(turn: Turn, prepared: PreparedPrompt): Promise<Settled> {
    const reading = this.#consume(turn);
    // A failure to send must not leave the reader waiting for events that will never come.
    const sent = this.#submit(turn.attached, prepared).catch((error) => {
      turn.stopReading = true;
      turn.feed?.wake();
      throw error;
    });
    const finished = (async (): Promise<Settled> => {
      try {
        await sent;
        // A command runs to completion inside its request.
        if (prepared.command !== undefined) return { terminal: "succeeded" };
        return { terminal: await reading };
      } catch (error) {
        return { error };
      }
    })();
    reading.catch(() => {});
    const outcome = await Promise.race([
      finished,
      turn.cancelled.promise.then(() => "cancel" as const),
    ]);
    if (outcome !== "cancel") return outcome;
    await this.#windDown(turn, reading, sent);
    return { terminal: "interrupted" };
  }

  async #submit(attached: Attached, prompt: PreparedPrompt): Promise<void> {
    const { api } = this.#deps;
    const sessionID = attached.id;
    if (prompt.synthetic.length > 0) {
      await api.synthetic({
        sessionID,
        text: prompt.synthetic.join("\n\n"),
        description: "ACP embedded context",
        delivery: "steer",
        resume: false,
      });
    }
    if (prompt.start.type === "compaction") {
      await api.compact({ sessionID, id: prompt.start.id });
      return;
    }
    if (prompt.command !== undefined) {
      await api.command({
        sessionID,
        name: prompt.command.name,
        text: prompt.slash?.args ?? "",
        files: prompt.files,
        delivery: "steer",
      });
      return;
    }
    await api.prompt({
      sessionID,
      id: prompt.start.id,
      text: prompt.text,
      files: prompt.files,
      ...(prompt.skills.length > 0 ? { skills: prompt.skills } : {}),
      delivery: "steer",
    });
  }

  /**
   * Reads events until the execution ends; rejects if the stream closes for good first.
   *
   * A successful end does not close the turn while a subagent it started still runs (see
   * `awaitingSubagents`). When the last such child finishes after its parent went idle, OpenCode
   * wakes the parent with the result, so the turn waits up to `SUBAGENT_WAKE_MS` for that run.
   */
  async #consume(turn: Turn): Promise<Terminal> {
    let ended: Terminal | undefined;
    let wakeBy: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = async (terminal: Terminal) => {
      clearTimeout(timer);
      await turn.asks;
      return terminal;
    };
    while (!turn.stopReading) {
      const event = await turn.feed!.next();
      if (event === WAKE) {
        if (
          ended !== undefined && wakeBy !== undefined && Date.now() >= wakeBy
        ) {
          return await finish(ended);
        }
        continue;
      }
      if (event === undefined) {
        clearTimeout(timer);
        throw RequestError.internal("OpenCode server is unavailable", {
          errorName: "ServerUnavailable",
        });
      }
      if (turn.stopReading) break;
      if (event.type === "adapter.reconnected") {
        const terminal = await this.#reconcile(turn);
        if (terminal !== undefined) return await finish(terminal);
        continue;
      }
      if (
        event.type === "session.execution.started" &&
        event.data.sessionID === turn.ctx.sessionID
      ) {
        // The parent woke again, typically with a subagent's result: the turn continues.
        ended = undefined;
        wakeBy = undefined;
        clearTimeout(timer);
      }
      const terminal = await this.#apply(turn, event);
      ended = terminal ?? ended;
      if (ended === undefined) continue;
      if (ended !== "succeeded") return await finish(ended);
      if (awaitingSubagents(turn.state, turn.ctx)) continue;
      if (terminal !== undefined) return await finish(ended);
      if (wakeBy === undefined) {
        // The last child finished while its parent was idle.
        wakeBy = Date.now() + SUBAGENT_WAKE_MS;
        timer = setTimeout(() => turn.feed?.wake(), SUBAGENT_WAKE_MS);
      }
    }
    clearTimeout(timer);
    return "interrupted";
  }

  /** Folds one event into the turn and acts on what it produced. */
  async #apply(
    turn: Turn,
    event: OpenCodeEvent,
  ): Promise<Terminal | undefined> {
    const folded = fold(turn.state, event, turn.ctx);
    turn.state = folded.state;
    for (const output of folded.outputs) await this.#interpret(turn, output);
    return folded.terminal;
  }

  /**
   * Settles a turn whose end may have happened while the stream was down.
   *
   * The stream does not replay, so a session that is no longer running ended unseen; its recorded
   * outcome stands in for the terminal event that was missed.
   */
  async #reconcile(turn: Turn): Promise<Terminal | undefined> {
    const { api } = this.#deps;
    try {
      const active = await api.activeSessions();
      if (turn.attached.id in active) return undefined;
      if (!turn.state.started) return undefined;
      const session = await api.getSession(turn.attached.id);
      log.info("turn reconciled after the event stream reconnected", {
        context: { sessionId: turn.attached.id, outcome: session.outcome },
      });
      return session.outcome ?? "succeeded";
    } catch (error) {
      log.warn("could not reconcile a turn after a reconnect", { error });
      return undefined;
    }
  }

  async #interpret(turn: Turn, output: Output): Promise<void> {
    const { api, connection } = this.#deps;
    const read = this.#deps.read ?? readFromDisk;
    switch (output.kind) {
      case "update": {
        const update = await withCompletedDiffs(
          output.update,
          output.diff,
          turn.ctx.cwd,
          read,
        );
        await connection.sessionUpdate(turn.attached.id, update);
        return;
      }
      case "permission": {
        const event = output.event;
        this.#queueAsk(
          turn,
          event.data.id,
          async () => {
            const params = await permissionRequest({
              event,
              clientSessionID: turn.attached.id,
              cwd: turn.ctx.cwd,
              tool: output.tool,
              child: output.child,
              read,
            });
            const decision = permissionDecision(
              await connection.request("session/request_permission", params),
            );
            // A tool the client let through or refused is worth a line, unlike every frame.
            log.info("permission answered", {
              context: {
                sessionID: event.data.sessionID,
                tool: output.tool?.name,
                decision,
              },
            });
            return decision;
          },
          "reject",
          (decision) =>
            api.replyPermission({
              sessionID: event.data.sessionID,
              requestID: event.data.id,
              decision,
            }),
        );
        return;
      }
      case "form": {
        // Ora cannot show OpenCode's forms, so each is cancelled at once; a question tells the
        // model to go on without an answer rather than wait for one.
        const form = output.form;
        const kind = isObject(form.metadata) ? form.metadata.kind : undefined;
        try {
          await api.cancelForm({
            sessionID: form.sessionID,
            formID: form.id,
            message: kind === "question" ? UNSHOWN_QUESTION : undefined,
          });
        } catch (error) {
          log.warn("could not cancel a form; interrupting its session", {
            error,
          });
          await this.#interrupt(form.sessionID);
        }
        return;
      }
      case "settled":
        turn.settled.get(output.id)?.();
        turn.settled.delete(output.id);
        return;
    }
  }

  /**
   * Queues one ask behind the ones before it.
   *
   * An ask the turn's cancel overtakes answers with `fallback` without reaching the client, and one
   * the server settled on its own — another client answered it — is dropped.
   */
  #queueAsk<A>(
    turn: Turn,
    id: string,
    ask: () => Promise<A>,
    fallback: A,
    respond: (answer: A) => Promise<void>,
  ): void {
    const settled = Promise.withResolvers<"settled">();
    turn.settled.set(id, () => settled.resolve("settled"));
    turn.asks = turn.asks.then(async () => {
      let answer: A | "settled";
      if (turn.isCancelled) {
        answer = fallback;
      } else {
        try {
          answer = await Promise.race([
            turn.cancelled.promise.then(() => fallback),
            settled.promise,
            ask(),
          ]);
        } catch (error) {
          log.warn("a permission ask failed; rejecting it", { error });
          answer = fallback;
        }
      }
      if (answer === "settled") return;
      try {
        await respond(answer);
      } catch (error) {
        log.debug("an ask answer was not accepted", { error });
      }
    });
  }

  /**
   * Interrupts a cancelled turn and waits, briefly, for the server to confirm.
   *
   * Without that confirmation in time the turn stops reading, and the calls it left open are
   * closed as failed, so the client is not left showing work that will never finish.
   */
  async #windDown(
    turn: Turn,
    reading: Promise<Terminal>,
    sent: Promise<void>,
  ): Promise<void> {
    await sent.catch(() => {});
    await this.#interrupt(turn.attached.id);
    if (turn.state.started) {
      const confirmed = await Promise.race([
        reading.then(() => true, () => false),
        delay(CANCEL_DRAIN_MS).then(() => false),
      ]);
      if (confirmed) return;
    }
    turn.stopReading = true;
    turn.feed?.wake();
    const abandoned = abandon(turn.state, turn.ctx);
    turn.state = abandoned.state;
    for (const output of abandoned.outputs) {
      await this.#interpret(turn, output).catch(() => {});
    }
  }

  /**
   * Keeps following subagents and background shells that outlive their turn, so their asks are
   * answered and the turns they wake reach the client; otherwise the turn's reader ends here.
   */
  #handoff(turn: Turn, settled: Settled): void {
    const feed = turn.feed;
    if (feed === undefined) return;
    if ("error" in settled || !pending(turn.state)) {
      if (turn.state.children.size > 0 && !("error" in settled)) {
        this.#background.set(turn.attached.id, {
          state: turn.state,
          stop: () => this.#background.delete(turn.attached.id),
        });
      }
      feed.close();
      return;
    }
    const follower: Turn = {
      ...turn,
      ctx: { sessionID: turn.ctx.sessionID, cwd: turn.ctx.cwd },
      state: { ...turn.state, started: false },
      asks: Promise.resolve(),
      settled: new Map(),
      cancelled: Promise.withResolvers<void>(),
      isCancelled: false,
      stopReading: false,
    };
    const background: Background = {
      get state() {
        return follower.state;
      },
      stop: () => {
        if (this.#background.get(turn.attached.id) === background) {
          this.#background.delete(turn.attached.id);
        }
        follower.isCancelled = true;
        follower.cancelled.resolve();
        follower.stopReading = true;
        feed.close();
      },
    };
    this.#background.set(turn.attached.id, background);
    void (async () => {
      try {
        while (!follower.stopReading) {
          const event = await feed.next();
          if (event === undefined || event === WAKE) break;
          if (event.type === "adapter.reconnected") continue;
          const terminal = await this.#apply(follower, event);
          if (terminal !== undefined && !pending(follower.state)) {
            await follower.asks;
            break;
          }
        }
      } catch (error) {
        log.warn("following background work failed", { error });
      } finally {
        feed.close();
        if (this.#background.get(turn.attached.id) === background) {
          // Subagents stay known, so a later turn can still attribute their late frames.
          this.#background.set(turn.attached.id, {
            state: follower.state,
            stop: () => this.#background.delete(turn.attached.id),
          });
        }
      }
    })();
  }

  /** Reports the context window the session now fills, and what it has cost, as `usage_update`. */
  async #sendUsage(turn: Turn): Promise<void> {
    const { api, catalogs, connection } = this.#deps;
    const last = turn.state.usage?.last;
    const used = last ? totalTokens(last) : 0;
    if (!used) return;
    try {
      const catalog = await catalogs.get(turn.attached.cwd);
      const model = findModel(
        catalog.models,
        currentModel(catalog, turn.attached.selection),
      );
      if (!model?.limit.context) return;
      const [info, subagents] = await Promise.all([
        api.getSession(turn.attached.id),
        subagentCost(api, turn.attached.id),
      ]);
      await connection.sessionUpdate(turn.attached.id, {
        sessionUpdate: "usage_update",
        used,
        size: model.limit.context,
        // Subagents record their spend on their own sessions; the session's cost includes them.
        cost: { amount: info.cost + subagents, currency: "USD" },
      });
    } catch (error) {
      log.warn("usage update failed", { error });
    }
  }

  async #interrupt(sessionID: string): Promise<void> {
    try {
      await Promise.race([
        this.#deps.api.interrupt(sessionID),
        delay(INTERRUPT_TIMEOUT_MS),
      ]);
    } catch (error) {
      log.debug("server interrupt failed", { context: { sessionID }, error });
    }
  }
}

/** The cost of every subagent session under `sessionID`, recursively. */
async function subagentCost(
  api: OpenCodeApi,
  sessionID: string,
  depth = 0,
): Promise<number> {
  if (depth > 8) return 0;
  let total = 0;
  let cursor: string | undefined;
  do {
    const page = await api.listSessions({
      parentID: sessionID,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const child of page.data) {
      total += child.cost + await subagentCost(api, child.id, depth + 1);
    }
    const next = page.cursor.next;
    cursor = typeof next === "string" ? next : undefined;
  } while (cursor !== undefined);
  return total;
}

/** Turns an unexpected failure into the JSON-RPC error the prompt answers with. */
function mapFailure(error: unknown): RequestError {
  if (error instanceof RequestError) return error;
  log.warn("prompt failed", { error });
  return RequestError.internal("OpenCode could not complete the prompt", {
    errorName: error instanceof Error ? error.name : "Error",
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}
