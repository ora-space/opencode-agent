// Adapted from OpenCode's `packages/cli/src/acp/translate.ts` and `compaction.ts`
// (MIT, see NOTICE.md in src/adapter).
import type { OpenCodeEvent } from "./opencode2/api.ts";
import type { JsonObject } from "./acp/rpc.ts";
import { type ChildSession, projectChildUpdate } from "./acp/child.ts";
import {
  completedToolUpdate,
  type DiffSource,
  failedToolUpdate,
  pendingToolCall,
  runningToolUpdate,
  type ToolContentPart,
  type ToolInput,
} from "./acp/tool.ts";

/** `_meta` key of the retry a session is waiting on; `null` once it resumes. */
export const RETRY_META = "opencode/retry";
/** `_meta` key of a compaction's progress, which ACP v1 has no update for. */
export const COMPACTION_META = "opencode/compaction";

/** What a turn submitted: a prompt, or a compaction, by the inbox id OpenCode will deliver. */
export type TurnStart = {
  readonly type: "input" | "compaction";
  readonly id: string;
};

export type Terminal = "succeeded" | "failed" | "interrupted";

export type TurnContext = {
  readonly sessionID: string;
  readonly cwd: string;
  /** Absent while following work that outlived its turn. */
  readonly start?: TurnStart;
};

type Tool = {
  readonly sessionID: string;
  readonly id: string;
  readonly name: string;
  readonly input: ToolInput;
  readonly metadata: Record<string, unknown>;
};

type Delegation = {
  /** The session that made the call: the root, or a subagent that delegated in turn. */
  readonly sessionID: string;
  readonly id: string;
  readonly metadata: Record<string, unknown>;
};

type StructuredError = {
  readonly type: string;
  readonly message: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
};

type Usage = {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
};

type Compaction = {
  readonly messageId: string;
  readonly reason: "auto" | "manual";
};

type RetryStatus = {
  readonly attempt: number;
  readonly nextRetryAt: string;
  readonly error: StructuredError;
};

export type TurnState = {
  /** Whether OpenCode delivered this turn's input, after which its events belong to the turn. */
  readonly started: boolean;
  readonly tools: ReadonlyMap<string, Tool>;
  readonly retries: ReadonlyMap<string, RetryStatus>;
  readonly compactions: ReadonlyMap<string, Compaction>;
  readonly children: ReadonlyMap<string, ChildSession>;
  readonly openChildren: ReadonlySet<string>;
  /**
   * The call that started each subagent still running in the background, by child session id.
   * OpenCode's task tool returns at once with `status: "running"`; the child's own end is the
   * only report that the delegation returned, so it is sent as a later update of that call.
   */
  readonly delegations: ReadonlyMap<string, Delegation>;
  /** Background shells that will wake the session, with the inbox id of their notice once queued. */
  readonly shells: ReadonlyMap<string, string | undefined>;
  readonly asks: ReadonlySet<string>;
  readonly finish?: string;
  readonly usage?: { readonly turn: Usage; readonly last: Usage };
  readonly stepError?: StructuredError;
  readonly executionError?: StructuredError;
};

type PermissionEvent = Extract<OpenCodeEvent, { type: "permission.asked" }>;
type FormEvent = Extract<OpenCodeEvent, { type: "form.created" }>;

/** One thing the turn runner has to do because of an event. */
export type Output =
  | {
    readonly kind: "update";
    readonly update: JsonObject;
    readonly diff?: DiffSource;
  }
  | {
    readonly kind: "permission";
    readonly event: PermissionEvent;
    readonly tool?: Tool;
    readonly child?: ChildSession;
  }
  | { readonly kind: "form"; readonly form: FormEvent["data"]["form"] }
  | { readonly kind: "settled"; readonly id: string };

export type Folded = {
  readonly state: TurnState;
  readonly outputs: ReadonlyArray<Output>;
  readonly terminal?: Terminal;
};

export const initialTurnState: TurnState = {
  started: false,
  tools: new Map(),
  retries: new Map(),
  compactions: new Map(),
  children: new Map(),
  openChildren: new Set(),
  delegations: new Map(),
  shells: new Map(),
  asks: new Set(),
};

/**
 * Folds one OpenCode event into a turn's state and the ACP updates it causes.
 *
 * Pure, so every ordering the server can produce is a plain unit test. Events of other sessions
 * are ignored unless they belong to a subagent this turn started, whose updates are projected onto
 * the root session with `opencode/child-session` metadata.
 */
export function fold(
  state: TurnState,
  event: OpenCodeEvent,
  ctx: TurnContext,
): Folded {
  if (event.type === "session.created") return childCreated(state, event, ctx);

  const sessionID = sessionIDOf(event);
  const child = sessionID === undefined
    ? undefined
    : state.children.get(sessionID);
  const openChild = child !== undefined && state.openChildren.has(child.id)
    ? child
    : undefined;

  if (
    event.type === "permission.asked" &&
    (event.data.sessionID === ctx.sessionID || openChild)
  ) {
    const tool = event.data.source?.id
      ? state.tools.get(toolKey(event.data.sessionID, event.data.source.id))
      : undefined;
    return {
      state: { ...state, asks: new Set(state.asks).add(event.data.id) },
      outputs: [{ kind: "permission", event, tool, child: openChild }],
    };
  }
  if (
    event.type === "form.created" &&
    (event.data.form.sessionID === ctx.sessionID || openChild)
  ) {
    return {
      state: { ...state, asks: new Set(state.asks).add(event.data.form.id) },
      outputs: [{ kind: "form", form: event.data.form }],
    };
  }
  const settledID = event.type === "permission.replied"
    ? event.data.requestID
    : event.type === "form.replied" || event.type === "form.cancelled"
    ? event.data.id
    : undefined;
  if (settledID !== undefined && state.asks.has(settledID)) {
    const asks = new Set(state.asks);
    asks.delete(settledID);
    return {
      state: { ...state, asks },
      outputs: [{ kind: "settled", id: settledID }],
    };
  }
  if (sessionID === undefined || (sessionID !== ctx.sessionID && !child)) {
    return { state, outputs: [] };
  }
  if (event.type === "session.inbox.enqueued") {
    return { state: shellNoticed(state, event), outputs: [] };
  }
  if (
    event.type === "session.inbox.delivered" ||
    event.type === "session.inbox.cancelled"
  ) {
    const settled = noticeSettled(state, event.data.inboxID);
    // Events before this turn's own input was delivered belong to whatever ran before it.
    const started = sessionID === ctx.sessionID &&
      event.type === "session.inbox.delivered" &&
      (ctx.start === undefined || event.data.inboxID === ctx.start.id);
    return {
      state: started ? { ...settled, started: true } : settled,
      outputs: [],
    };
  }
  if (!child && !state.started) return { state, outputs: [] };
  return child
    ? childEvent(state, event, ctx, child)
    : rootEvent(state, event, ctx);
}

/** Whether work that outlives the turn, such as a subagent or a background shell, can still wake it. */
export function pending(state: TurnState): boolean {
  return state.openChildren.size > 0 || state.shells.size > 0;
}

/**
 * Whether a subagent this turn started is still running.
 *
 * OpenCode's task tool returns while the child works in the background, and the parent may end
 * its execution before the child does; the child's result then wakes the parent again. Ora drops
 * whatever arrives while no prompt is open, so the turn stays open until such a child is done.
 */
export function awaitingSubagents(state: TurnState, ctx: TurnContext): boolean {
  if (ctx.start === undefined) return false;
  for (const id of state.openChildren) {
    if (state.children.get(id)?.turnID === ctx.start.id) return true;
  }
  return false;
}

/** The error a failed turn answers its prompt with, if the turn failed. */
export function turnFailure(state: TurnState): StructuredError | undefined {
  const error = state.stepError ?? state.executionError;
  if (
    error && error.type !== "aborted" &&
    error.type !== "provider.content-filter"
  ) {
    return error;
  }
  return undefined;
}

/** The `session/prompt` result of a turn that ended. */
export function promptResponse(
  state: TurnState,
  sessionID: string,
  terminal: Terminal,
): JsonObject {
  const tokens = state.usage?.turn;
  const usage = tokens
    ? {
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      totalTokens: totalTokens(tokens),
      ...(tokens.reasoning > 0 ? { thoughtTokens: tokens.reasoning } : {}),
      ...(tokens.cache.read > 0 ? { cachedReadTokens: tokens.cache.read } : {}),
      ...(tokens.cache.write > 0
        ? { cachedWriteTokens: tokens.cache.write }
        : {}),
    }
    : undefined;
  const error = (state.stepError ?? state.executionError)?.type;
  const retry = state.retries.get(sessionID);
  return {
    stopReason: stopReason(terminal, state.finish, error),
    ...(usage ? { usage } : {}),
    _meta: retry ? { [RETRY_META]: retry } : {},
  };
}

/**
 * Closes what a turn abandoned: its tools end as failed, and a running compaction as cancelled.
 *
 * Used when the server did not confirm a cancel in time, so the client is not left showing calls
 * that will never finish.
 */
export function abandon(state: TurnState, ctx: TurnContext): Folded {
  const compaction = state.compactions.get(ctx.sessionID);
  const compactions = new Map(state.compactions);
  compactions.delete(ctx.sessionID);
  return {
    state: { ...state, tools: new Map(), compactions },
    outputs: [
      ...[...state.tools.values()].flatMap((tool) =>
        route(ctx, state.children.get(tool.sessionID), {
          sessionUpdate: "tool_call_update",
          ...failedToolUpdate({
            toolCallId: tool.id,
            toolName: tool.name,
            toolInput: tool.input,
            metadata: tool.metadata,
            content: [],
            error: "Cancelled",
            cwd: ctx.cwd,
          }),
        })
      ),
      ...(compaction
        ? route(
          ctx,
          undefined,
          compactionMarker(compaction, "failed", {
            type: "aborted",
            message: "Compaction cancelled",
          }),
        )
        : []),
    ],
  };
}

/** The message id of one reasoning block, stable between live updates and a replay. */
export function reasoningMessageID(messageID: string, ordinal: number): string {
  return `${messageID}:reasoning:${ordinal}`;
}

export function totalTokens(usage: Usage): number {
  return usage.input + usage.output + usage.reasoning + usage.cache.read +
    usage.cache.write;
}

function childCreated(
  state: TurnState,
  event: Extract<OpenCodeEvent, { type: "session.created" }>,
  ctx: TurnContext,
): Folded {
  const parentID = event.data.parentID;
  if (!parentID) return { state, outputs: [] };
  const parent = parentID === ctx.sessionID
    ? undefined
    : state.children.get(parentID);
  if (!parent && parentID !== ctx.sessionID) return { state, outputs: [] };
  const child: ChildSession = {
    id: event.data.sessionID,
    parentID,
    depth: parent ? parent.depth + 1 : 1,
    title: event.data.title,
    turnID: parent ? parent.turnID : ctx.start?.id,
  };
  return {
    state: {
      ...state,
      children: new Map(state.children).set(child.id, child),
      openChildren: new Set(state.openChildren).add(child.id),
    },
    outputs: [],
  };
}

function rootEvent(
  state: TurnState,
  event: OpenCodeEvent,
  ctx: TurnContext,
): Folded {
  switch (event.type) {
    case "session.step.started":
      return sessionEvent({ ...state, stepError: undefined }, event, ctx);
    case "session.step.ended":
      return {
        state: {
          ...recordStep(state, event.data.tokens),
          finish: event.data.finish,
        },
        outputs: [],
      };
    case "session.step.failed": {
      const recorded = event.data.tokens
        ? recordStep(state, event.data.tokens)
        : state;
      return {
        state: { ...recorded, stepError: event.data.error },
        outputs: [],
      };
    }
    case "session.execution.succeeded":
      return {
        state: { ...state, started: ctx.start !== undefined },
        outputs: [],
        terminal: "succeeded",
      };
    case "session.execution.interrupted":
      return {
        state: { ...state, started: ctx.start !== undefined },
        outputs: [],
        terminal: "interrupted",
      };
    case "session.execution.failed":
      return {
        state: {
          ...state,
          started: ctx.start !== undefined,
          executionError: event.data.error,
        },
        outputs: [],
        terminal: "failed",
      };
    default:
      return sessionEvent(state, event, ctx);
  }
}

function childEvent(
  state: TurnState,
  event: OpenCodeEvent,
  ctx: TurnContext,
  child: ChildSession,
): Folded {
  switch (event.type) {
    case "session.execution.started":
      return {
        state: {
          ...state,
          openChildren: new Set(state.openChildren).add(child.id),
        },
        outputs: [],
      };
    case "session.execution.succeeded":
    case "session.execution.interrupted":
    case "session.execution.failed": {
      const openChildren = new Set(state.openChildren);
      openChildren.delete(child.id);
      const delegation = state.delegations.get(child.id);
      if (delegation === undefined) {
        return { state: { ...state, openChildren }, outputs: [] };
      }
      const delegations = new Map(state.delegations);
      delegations.delete(child.id);
      // Ora reads a delegation as returned only from the call's own result naming the child with
      // `status: "completed"`, so the child's end restates that result with its final status.
      const status = event.type === "session.execution.succeeded"
        ? "completed"
        : event.type === "session.execution.failed"
        ? "failed"
        : "interrupted";
      return {
        state: { ...state, openChildren, delegations },
        outputs: route(
          ctx,
          delegation.sessionID === ctx.sessionID
            ? undefined
            : state.children.get(delegation.sessionID),
          {
            sessionUpdate: "tool_call_update",
            toolCallId: delegation.id,
            status: "completed",
            rawOutput: {
              metadata: { ...delegation.metadata, sessionID: child.id, status },
            },
          },
        ),
      };
    }
    default:
      return sessionEvent(state, event, ctx, child);
  }
}

function sessionEvent(
  state: TurnState,
  event: OpenCodeEvent,
  ctx: TurnContext,
  child?: ChildSession,
): Folded {
  const sessionID = child?.id ?? ctx.sessionID;
  const send = (update: JsonObject) => route(ctx, child, update);
  switch (event.type) {
    case "session.step.started": {
      if (!state.retries.has(sessionID)) return { state, outputs: [] };
      const retries = new Map(state.retries);
      retries.delete(sessionID);
      return {
        state: { ...state, retries },
        outputs: send({
          sessionUpdate: "session_info_update",
          _meta: { [RETRY_META]: null },
        }),
      };
    }
    case "session.retry.scheduled": {
      const retry: RetryStatus = {
        attempt: event.data.attempt,
        nextRetryAt: new Date(event.data.at).toISOString(),
        error: event.data.error,
      };
      return {
        state: {
          ...state,
          retries: new Map(state.retries).set(sessionID, retry),
        },
        outputs: send({
          sessionUpdate: "session_info_update",
          _meta: { [RETRY_META]: retry as unknown as JsonObject },
        }),
      };
    }
    case "session.compaction.started": {
      const compaction: Compaction = {
        messageId: event.data.inputID ?? event.id,
        reason: event.data.reason,
      };
      return {
        state: {
          ...state,
          compactions: new Map(state.compactions).set(sessionID, compaction),
        },
        outputs: send(compactionMarker(compaction, "started")),
      };
    }
    case "session.compaction.ended":
    case "session.compaction.failed": {
      const current = state.compactions.get(sessionID);
      const compactions = new Map(state.compactions);
      compactions.delete(sessionID);
      if (event.type === "session.compaction.ended") {
        return {
          state: { ...state, compactions },
          outputs: current
            ? send(
              compactionMarker(
                { ...current, reason: event.data.reason },
                "completed",
              ),
            )
            : [],
        };
      }
      // Auto compaction can fail without ever reporting its start.
      const opened = current ?? {
        messageId: event.data.inputID ?? event.id,
        reason: event.data.reason,
      };
      return {
        state: { ...state, compactions },
        outputs: send(
          compactionMarker(
            { ...opened, reason: event.data.reason },
            "failed",
            event.data.error,
          ),
        ),
      };
    }
    case "session.text.delta":
      return {
        state,
        outputs: send({
          sessionUpdate: "agent_message_chunk",
          messageId: event.data.assistantMessageID,
          content: { type: "text", text: event.data.delta },
        }),
      };
    case "session.reasoning.delta":
      return {
        state,
        outputs: send({
          sessionUpdate: "agent_thought_chunk",
          messageId: reasoningMessageID(
            event.data.assistantMessageID,
            event.data.ordinal,
          ),
          content: { type: "text", text: event.data.delta },
        }),
      };
    case "session.tool.input.started":
      return {
        state: {
          ...state,
          tools: new Map(state.tools).set(
            toolKey(event.data.sessionID, event.data.id),
            newTool(event.data.sessionID, event.data.id, event.data.name),
          ),
        },
        outputs: send({
          sessionUpdate: "tool_call",
          ...pendingToolCall({
            toolCallId: event.data.id,
            toolName: event.data.name,
            toolInput: {},
            cwd: ctx.cwd,
          }),
        }),
      };
    case "session.tool.called": {
      const key = toolKey(event.data.sessionID, event.data.id);
      const tool = {
        ...(state.tools.get(key) ??
          newTool(event.data.sessionID, event.data.id)),
        input: event.data.input as ToolInput,
      };
      return {
        state: { ...state, tools: new Map(state.tools).set(key, tool) },
        outputs: send({
          sessionUpdate: "tool_call_update",
          ...runningToolUpdate({
            toolCallId: event.data.id,
            toolName: tool.name,
            toolInput: tool.input,
            cwd: ctx.cwd,
          }),
        }),
      };
    }
    case "session.tool.progress": {
      const key = toolKey(event.data.sessionID, event.data.id);
      const current = state.tools.get(key);
      if (current === undefined) return { state, outputs: [] };
      return {
        state: {
          ...state,
          tools: new Map(state.tools).set(key, {
            ...current,
            metadata: event.data.metadata as Record<string, unknown>,
          }),
        },
        outputs: send({
          sessionUpdate: "tool_call_update",
          ...runningToolUpdate({
            toolCallId: event.data.id,
            toolName: current.name,
            toolInput: current.input,
            cwd: ctx.cwd,
          }),
        }),
      };
    }
    case "session.tool.success": {
      const key = toolKey(event.data.sessionID, event.data.id);
      const tool = state.tools.get(key) ??
        newTool(event.data.sessionID, event.data.id);
      const tools = new Map(state.tools);
      tools.delete(key);
      const metadata = event.data.metadata as
        | Record<string, unknown>
        | undefined;
      // A shell moved to the background reports its end through a notice that wakes the session.
      const shellID = metadata?.status === "running"
        ? metadata.shellID
        : undefined;
      const shells = typeof shellID === "string" && !state.shells.has(shellID)
        ? new Map(state.shells).set(shellID, undefined)
        : state.shells;
      // A subagent left running in the background names its session beside that status.
      const delegated = metadata?.status === "running" &&
          typeof metadata.sessionID === "string"
        ? metadata.sessionID
        : undefined;
      const delegations = delegated === undefined
        ? state.delegations
        : new Map(state.delegations).set(delegated, {
          sessionID: event.data.sessionID,
          id: event.data.id,
          metadata: metadata ?? {},
        });
      return {
        state: { ...state, tools, shells, delegations },
        outputs: send({
          sessionUpdate: "tool_call_update",
          ...completedToolUpdate({
            toolCallId: event.data.id,
            toolName: tool.name,
            toolInput: tool.input,
            metadata,
            content: event.data.content as ToolContentPart[],
            cwd: ctx.cwd,
          }),
        }).map((output) =>
          output.kind === "update"
            ? {
              ...output,
              diff: { toolName: tool.name, input: tool.input, metadata },
            }
            : output
        ),
      };
    }
    case "session.tool.failed": {
      const key = toolKey(event.data.sessionID, event.data.id);
      const tool = state.tools.get(key) ??
        newTool(event.data.sessionID, event.data.id);
      const tools = new Map(state.tools);
      tools.delete(key);
      return {
        state: { ...state, tools },
        outputs: send({
          sessionUpdate: "tool_call_update",
          ...failedToolUpdate({
            toolCallId: event.data.id,
            toolName: tool.name,
            toolInput: tool.input,
            metadata: (event.data.metadata as Record<string, unknown>) ??
              tool.metadata,
            content: (event.data.content ?? []) as ToolContentPart[],
            error: event.data.error.message,
            cwd: ctx.cwd,
          }),
        }),
      };
    }
    default:
      return { state, outputs: [] };
  }
}

/**
 * Sends an update for the root session as is, and a subagent's only while it serves this turn.
 *
 * A subagent's updates are projected onto the root session, so Ora shows them inside the call that
 * delegated to it. One started by an earlier turn, or followed after its turn ended, is not shown:
 * its frames would land in a turn they do not belong to.
 */
function route(
  ctx: TurnContext,
  child: ChildSession | undefined,
  update: JsonObject,
): Output[] {
  if (child === undefined) return [{ kind: "update", update }];
  if (ctx.start === undefined || child.turnID !== ctx.start.id) return [];
  return [{ kind: "update", update: projectChildUpdate(update, child) }];
}

function compactionMarker(
  compaction: Compaction,
  status: "started" | "completed" | "failed",
  error?: StructuredError,
): JsonObject {
  return {
    sessionUpdate: "session_info_update",
    _meta: {
      [COMPACTION_META]: {
        status,
        messageId: compaction.messageId,
        reason: compaction.reason,
        ...(error
          ? { error: { type: error.type, message: error.message } }
          : {}),
      },
    },
  };
}

function newTool(sessionID: string, id: string, name = "tool"): Tool {
  return { sessionID, id, name, input: {}, metadata: {} };
}

/** A background shell's notice wakes the session once delivered, so the shell stays pending until then. */
function shellNoticed(
  state: TurnState,
  event: Extract<OpenCodeEvent, { type: "session.inbox.enqueued" }>,
): TurnState {
  const item = event.data.item as {
    type?: string;
    payload?: { metadata?: Record<string, unknown> };
  };
  const metadata = item.type === "synthetic"
    ? item.payload?.metadata
    : undefined;
  // Only a job's notice wakes the session: a user's shell command queues one without a job id.
  if (
    typeof metadata?.shellID !== "string" || typeof metadata.jobID !== "string"
  ) {
    return state;
  }
  return {
    ...state,
    shells: new Map(state.shells).set(metadata.shellID, event.data.inboxID),
  };
}

function noticeSettled(state: TurnState, inboxID: string): TurnState {
  const shells = new Map(
    [...state.shells].filter(([, notice]) => notice !== inboxID),
  );
  return shells.size === state.shells.size ? state : { ...state, shells };
}

function recordStep(state: TurnState, tokens: Usage): TurnState {
  const turn = state.usage?.turn;
  return {
    ...state,
    usage: {
      turn: turn
        ? {
          input: turn.input + tokens.input,
          output: turn.output + tokens.output,
          reasoning: turn.reasoning + tokens.reasoning,
          cache: {
            read: turn.cache.read + tokens.cache.read,
            write: turn.cache.write + tokens.cache.write,
          },
        }
        : tokens,
      last: tokens,
    },
  };
}

function sessionIDOf(event: OpenCodeEvent): string | undefined {
  const data = (event as { data?: unknown }).data;
  if (typeof data === "object" && data !== null && "sessionID" in data) {
    const sessionID = (data as { sessionID: unknown }).sessionID;
    if (typeof sessionID === "string") return sessionID;
  }
  if (event.type === "form.created") return event.data.form.sessionID;
  return undefined;
}

function toolKey(sessionID: string, id: string): string {
  return `${sessionID}:${id}`;
}

function stopReason(
  terminal: Terminal,
  finish: string | undefined,
  error: string | undefined,
): string {
  if (terminal === "interrupted" || error === "aborted") return "cancelled";
  if (finish === "length") return "max_tokens";
  if (finish === "content-filter" || error === "provider.content-filter") {
    return "refusal";
  }
  return "end_turn";
}
