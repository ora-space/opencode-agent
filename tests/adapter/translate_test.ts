import { assertEquals } from "@std/assert";
import {
  abandon,
  fold,
  initialTurnState,
  type Output,
  promptResponse,
  type TurnContext,
  type TurnState,
} from "../../src/adapter/translate.ts";
import type { OpenCodeEvent } from "../../src/adapter/opencode2/api.ts";
import { event } from "./fake-api.ts";

const ctx: TurnContext = {
  sessionID: "ses_root",
  cwd: "/repo",
  start: { type: "input", id: "msg_start" },
};

/** Folds events in order, collecting every update they produce. */
function run(
  events: OpenCodeEvent[],
  state: TurnState = initialTurnState,
  context: TurnContext = ctx,
) {
  const outputs: Output[] = [];
  let terminal: string | undefined;
  for (const item of events) {
    const folded = fold(state, item, context);
    state = folded.state;
    outputs.push(...folded.outputs);
    terminal = folded.terminal ?? terminal;
  }
  const updates = outputs.flatMap((output) =>
    output.kind === "update" ? [output.update] : []
  );
  return { state, outputs, updates, terminal };
}

const delivered = event("session.inbox.delivered", {
  sessionID: "ses_root",
  inboxID: "msg_start",
});

Deno.test("a subagent's updates are projected onto the root session", () => {
  const { updates } = run([
    delivered,
    event("session.created", {
      sessionID: "ses_child",
      parentID: "ses_root",
      title: "Explore",
    }),
    event("session.tool.input.started", {
      sessionID: "ses_child",
      assistantMessageID: "msg_c",
      id: "call_9",
      name: "grep",
    }),
  ]);
  assertEquals(updates.length, 1);
  assertEquals(updates[0].toolCallId, "ses_child:call_9");
  assertEquals(updates[0]._meta, {
    "opencode/child-session": {
      id: "ses_child",
      parentID: "ses_root",
      depth: 1,
      title: "Explore",
    },
  });
});

Deno.test("a background subagent's end is reported on the call that started it", () => {
  const { updates } = run([
    delivered,
    event("session.tool.input.started", {
      sessionID: "ses_root",
      assistantMessageID: "msg_a",
      id: "call_1",
      name: "subagent",
    }),
    event("session.created", { sessionID: "ses_child", parentID: "ses_root" }),
    event("session.tool.success", {
      sessionID: "ses_root",
      assistantMessageID: "msg_a",
      id: "call_1",
      content: [{
        type: "text",
        text: "The subagent is working in the background.",
      }],
      metadata: { sessionID: "ses_child", status: "running", truncated: false },
      executed: true,
    }),
    event("session.execution.started", { sessionID: "ses_child" }),
    event("session.execution.succeeded", { sessionID: "ses_child" }),
  ]);
  // Ora settles a delegation only from the call's result naming the child as completed.
  assertEquals(updates.at(-1), {
    sessionUpdate: "tool_call_update",
    toolCallId: "call_1",
    status: "completed",
    rawOutput: {
      metadata: {
        sessionID: "ses_child",
        status: "completed",
        truncated: false,
      },
    },
  });
});

Deno.test("a subagent that delegates in turn reports its own call projected", () => {
  const { updates } = run([
    delivered,
    event("session.created", { sessionID: "ses_child", parentID: "ses_root" }),
    event("session.tool.success", {
      sessionID: "ses_child",
      assistantMessageID: "msg_c",
      id: "call_2",
      content: [],
      metadata: { sessionID: "ses_grandchild", status: "running" },
      executed: true,
    }),
    event("session.created", {
      sessionID: "ses_grandchild",
      parentID: "ses_child",
    }),
    event("session.execution.failed", { sessionID: "ses_grandchild" }),
  ]);
  const last = updates.at(-1)!;
  assertEquals(last.toolCallId, "ses_child:call_2");
  assertEquals(last.rawOutput, {
    metadata: { sessionID: "ses_grandchild", status: "failed" },
  });
});

Deno.test("a subagent another turn started stays out of this one", () => {
  const { updates } = run([
    delivered,
    event("session.created", { sessionID: "ses_child", parentID: "ses_root" }),
  ]);
  const next: TurnContext = {
    ...ctx,
    start: { type: "input", id: "msg_next" },
  };
  const later = run(
    [
      event("session.tool.input.started", {
        sessionID: "ses_child",
        assistantMessageID: "msg_c",
        id: "call_1",
        name: "read",
      }),
    ],
    run([
      delivered,
      event("session.created", {
        sessionID: "ses_child",
        parentID: "ses_root",
      }),
    ]).state,
    next,
  );
  assertEquals(updates, []);
  assertEquals(later.updates, []);
});

Deno.test("a scheduled retry is announced and cleared when the next step starts", () => {
  const at = Date.UTC(2026, 0, 1);
  const { updates } = run([
    delivered,
    event("session.retry.scheduled", {
      sessionID: "ses_root",
      attempt: 2,
      at,
      error: { type: "provider.rate-limit", message: "slow down" },
    }),
    event("session.step.started", {
      sessionID: "ses_root",
      assistantMessageID: "msg_a",
    }),
  ]);
  assertEquals(updates, [
    {
      sessionUpdate: "session_info_update",
      _meta: {
        "opencode/retry": {
          attempt: 2,
          nextRetryAt: new Date(at).toISOString(),
          error: { type: "provider.rate-limit", message: "slow down" },
        },
      },
    },
    { sessionUpdate: "session_info_update", _meta: { "opencode/retry": null } },
  ]);
});

Deno.test("an abandoned turn closes its open tools as failed", () => {
  const { state } = run([
    delivered,
    event("session.tool.input.started", {
      sessionID: "ses_root",
      assistantMessageID: "msg_a",
      id: "call_1",
      name: "bash",
    }),
  ]);
  const abandoned = abandon(state, ctx);
  const updates = abandoned.outputs.flatMap((output) =>
    output.kind === "update" ? [output.update] : []
  );
  assertEquals(updates.map((update) => [update.toolCallId, update.status]), [
    ["call_1", "failed"],
  ]);
  assertEquals(abandoned.state.tools.size, 0);
});

Deno.test("stop reasons follow how the turn ended", () => {
  const tokens = {
    input: 1,
    output: 1,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  const ended = (finish: string) =>
    run([
      delivered,
      event("session.step.ended", {
        sessionID: "ses_root",
        assistantMessageID: "msg_a",
        finish,
        cost: 0,
        tokens,
      }),
    ]).state;
  assertEquals(
    promptResponse(ended("stop"), "ses_root", "succeeded").stopReason,
    "end_turn",
  );
  assertEquals(
    promptResponse(ended("length"), "ses_root", "succeeded").stopReason,
    "max_tokens",
  );
  assertEquals(
    promptResponse(ended("content-filter"), "ses_root", "succeeded").stopReason,
    "refusal",
  );
  assertEquals(
    promptResponse(ended("stop"), "ses_root", "interrupted").stopReason,
    "cancelled",
  );
});

Deno.test("a background shell keeps the turn pending until its notice is delivered", () => {
  const { state } = run([
    delivered,
    event("session.tool.input.started", {
      sessionID: "ses_root",
      assistantMessageID: "msg_a",
      id: "call_sh",
      name: "bash",
    }),
    event("session.tool.success", {
      sessionID: "ses_root",
      assistantMessageID: "msg_a",
      id: "call_sh",
      content: [{ type: "text", text: "started" }],
      metadata: { status: "running", shellID: "sh_1" },
      executed: true,
    }),
  ]);
  assertEquals([...state.shells.keys()], ["sh_1"]);
  const queued = run([
    event("session.inbox.enqueued", {
      sessionID: "ses_root",
      inboxID: "msg_notice",
      item: {
        type: "synthetic",
        payload: { metadata: { shellID: "sh_1", jobID: "job_1" } },
      },
    }),
    event("session.inbox.delivered", {
      sessionID: "ses_root",
      inboxID: "msg_notice",
    }),
  ], state);
  assertEquals(queued.state.shells.size, 0);
});
