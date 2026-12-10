import { assert, assertEquals } from "@std/assert";
import type { JsonValue } from "@ora-space/plugin-sdk";
import { OpenCodeAcpAgent } from "../../src/adapter/agent.ts";
import { event, FakeApi, session } from "./fake-api.ts";

type Obj = { [key: string]: JsonValue };

const CWD = Deno.build.os === "windows" ? "C:\\work\\repo" : "/work/repo";

/** An ACP client talking to the agent the way Ora does, recording every frame it receives. */
class Client {
  readonly frames: Obj[] = [];
  readonly agent: OpenCodeAcpAgent;
  /** How the client answers `session/request_permission`. */
  permission: (params: Obj) => JsonValue = () => ({
    outcome: { outcome: "selected", optionId: "once" },
  });
  #nextId = 1;
  #waiters: Array<
    { match: (frame: Obj) => boolean; done: (frame: Obj) => void }
  > = [];

  constructor(readonly api: FakeApi) {
    this.agent = new OpenCodeAcpAgent(api, (frame) => {
      this.#receive(frame as Obj);
      return Promise.resolve();
    }, {
      version: "2.5.1",
      read: () => Promise.reject(new Error("no disk in tests")),
    });
  }

  async start(): Promise<void> {
    await this.agent.start();
    await this.api.connected();
  }

  stop(): Promise<void> {
    return this.agent.stop();
  }

  /** Sends a request and resolves with its whole response frame. */
  request(method: string, params: Obj): Promise<Obj> {
    const id = this.#nextId++;
    const answered = this.waitFor((frame) =>
      frame.id === id && !("method" in frame)
    );
    this.agent.receive({ jsonrpc: "2.0", id, method, params });
    return answered;
  }

  notify(method: string, params: Obj): void {
    this.agent.receive({ jsonrpc: "2.0", method, params });
  }

  waitFor(match: (frame: Obj) => boolean): Promise<Obj> {
    const seen = this.frames.find(match);
    if (seen) return Promise.resolve(seen);
    return new Promise((done) => this.#waiters.push({ match, done }));
  }

  /** Every `session/update` the session received, in order. */
  updates(sessionId: string): Obj[] {
    return this.frames.flatMap((frame) => {
      const params = frame.params as Obj | undefined;
      return frame.method === "session/update" &&
          params?.sessionId === sessionId
        ? [params.update as Obj]
        : [];
    });
  }

  #receive(frame: Obj): void {
    this.frames.push(frame);
    if (frame.method === "session/request_permission") {
      const answer = this.permission(frame.params as Obj);
      queueMicrotask(() =>
        this.agent.receive({ jsonrpc: "2.0", id: frame.id!, result: answer })
      );
    }
    for (const waiter of [...this.#waiters]) {
      if (waiter.match(frame)) {
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
        waiter.done(frame);
      }
    }
  }
}

async function withClient(
  body: (client: Client, api: FakeApi) => Promise<void>,
  setup: (api: FakeApi) => void = () => {},
): Promise<void> {
  const api = new FakeApi();
  setup(api);
  const client = new Client(api);
  await client.start();
  try {
    await body(client, api);
  } finally {
    await client.stop();
  }
}

async function newSession(client: Client, extra: Obj = {}): Promise<string> {
  const response = await client.request("session/new", {
    cwd: CWD,
    mcpServers: [],
    ...extra,
  });
  return (response.result as Obj).sessionId as string;
}

/** The events of one turn that ran to completion, saying `text` and reading `README.md`. */
function completedTurn(sessionID: string, inboxID: string, text: string) {
  const messageID = "msg_assistant";
  const tokens = {
    input: 10,
    output: 5,
    reasoning: 0,
    cache: { read: 2, write: 0 },
  };
  return [
    event("session.inbox.delivered", { sessionID, inboxID }),
    event("session.execution.started", { sessionID }),
    event("session.step.started", { sessionID, assistantMessageID: messageID }),
    event("session.text.delta", {
      sessionID,
      assistantMessageID: messageID,
      ordinal: 0,
      delta: text,
    }),
    event("session.tool.input.started", {
      sessionID,
      assistantMessageID: messageID,
      id: "call_1",
      name: "read",
    }),
    event("session.tool.called", {
      sessionID,
      assistantMessageID: messageID,
      id: "call_1",
      input: { filePath: "README.md" },
    }),
    event("session.tool.success", {
      sessionID,
      assistantMessageID: messageID,
      id: "call_1",
      content: [{ type: "text", text: "hello" }],
      executed: true,
    }),
    event("session.step.ended", {
      sessionID,
      assistantMessageID: messageID,
      finish: "stop",
      cost: 0.01,
      tokens,
    }),
    event("session.execution.succeeded", { sessionID }),
  ];
}

Deno.test("initialize advertises what Ora reads", async () => {
  await withClient(async (client) => {
    const response = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { session: { configOptions: {} } },
    });
    const result = response.result as Obj;
    assertEquals(result.protocolVersion, 1);
    assertEquals(result.agentCapabilities, {
      loadSession: true,
      mcpCapabilities: { http: true, sse: false },
      promptCapabilities: { embeddedContext: true, image: true },
      sessionCapabilities: {
        additionalDirectories: {},
        close: {},
        delete: {},
        fork: {},
        list: {},
        resume: {},
      },
    });
    assertEquals(result.agentInfo, { name: "OpenCode", version: "2.5.1" });
  });
});

Deno.test("session/new answers with the native id and selectors, then the commands", async () => {
  await withClient(async (client, api) => {
    const response = await client.request("session/new", {
      cwd: CWD,
      mcpServers: [
        {
          name: "files",
          command: "node",
          args: ["server.js"],
          env: [{ name: "A", value: "1" }],
        },
        {
          type: "http",
          name: "ora-workflow-completion",
          url: "http://127.0.0.1:9/mcp",
          headers: [],
        },
      ],
    });
    const result = response.result as Obj;
    const sessionId = result.sessionId as string;
    assert(sessionId.startsWith("ses_"));
    assertEquals(result.configOptions, [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "anthropic/claude",
        options: [
          { value: "anthropic/claude", name: "Anthropic / Claude" },
          { value: "openai/gpt", name: "OpenAI / GPT" },
        ],
      },
      {
        id: "effort",
        name: "Effort",
        description: "Available effort levels for this model",
        category: "thought_level",
        type: "select",
        currentValue: "default",
        options: [
          { value: "high", name: "High" },
          { value: "low", name: "Low" },
          { value: "default", name: "Default" },
        ],
      },
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "build",
        options: [
          { value: "build", name: "Build" },
          { value: "plan", name: "Plan" },
        ],
      },
    ]);
    const commands = await client.waitFor((frame) =>
      ((frame.params as Obj | undefined)?.update as Obj | undefined)
        ?.sessionUpdate === "available_commands_update"
    );
    // The commands follow the response that names the session.
    assert(client.frames.indexOf(commands) > client.frames.indexOf(response));
    assertEquals(((commands.params as Obj).update as Obj).availableCommands, [
      { name: "review", description: "Review changes" },
      { name: "compact", description: "Compact the session" },
      { name: "pdf", description: "Read PDFs" },
    ]);
    assertEquals(api.called("addMcp"), [
      {
        server: "files",
        location: { directory: CWD },
        config: {
          type: "local",
          command: ["node", "server.js"],
          environment: { A: "1" },
        },
      },
      {
        server: "ora-workflow-completion",
        location: { directory: CWD },
        config: {
          type: "remote",
          url: "http://127.0.0.1:9/mcp",
          headers: {},
          oauth: false,
        },
      },
    ]);
  });
});

Deno.test("session/new refuses SSE MCP servers and relative directories", async () => {
  await withClient(async (client) => {
    const sse = await client.request("session/new", {
      cwd: CWD,
      mcpServers: [{ type: "sse", name: "old", url: "http://x", headers: [] }],
    });
    assertEquals((sse.error as Obj).code, -32602);
    const relative = await client.request("session/new", {
      cwd: "repo",
      mcpServers: [],
    });
    assertEquals((relative.error as Obj).code, -32602);
  });
});

Deno.test("additional directories become external_directory grants", async () => {
  const extra = Deno.build.os === "windows" ? "C:\\shared" : "/shared";
  await withClient(async (client, api) => {
    await newSession(client, { additionalDirectories: [extra] });
    const created = api.called("createSession")[0] as Obj;
    assertEquals(
      (created.metadata as Obj)["opencode.acp.additionalDirectories"],
      [extra],
    );
    const rules = created.permissions as Obj[];
    assert(rules.length >= 1);
    assertEquals(rules[0].action, "external_directory");
    assertEquals(rules[0].effect, "allow");
  });
});

Deno.test("set_config_option switches the model and answers the full selectors", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    const response = await client.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "openai/gpt",
    });
    const options = (response.result as Obj).configOptions as Obj[];
    assertEquals(options.map((option) => option.id), ["model", "mode"]);
    assertEquals(options[0].currentValue, "openai/gpt");
    assertEquals(api.called("switchModel"), [{
      sessionID: sessionId,
      model: { providerID: "openai", id: "gpt", variant: undefined },
    }]);

    const effort = await client.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "anthropic/claude/high",
    });
    const effortOptions = (effort.result as Obj).configOptions as Obj[];
    assertEquals(effortOptions[1].currentValue, "high");

    const unknown = await client.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "nobody/nothing",
    });
    assertEquals((unknown.error as Obj).code, -32602);
  });
});

Deno.test("a model switch made elsewhere reaches the client; this adapter's own echo does not", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    await client.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "openai/gpt",
    });
    api.emit(event("session.model.selected", {
      sessionID: sessionId,
      model: { providerID: "openai", id: "gpt" },
    }));
    api.emit(event("session.model.selected", {
      sessionID: sessionId,
      model: { providerID: "anthropic", id: "claude" },
    }));
    const update = await client.waitFor((frame) =>
      ((frame.params as Obj | undefined)?.update as Obj | undefined)
        ?.sessionUpdate === "config_option_update"
    );
    const options = ((update.params as Obj).update as Obj)
      .configOptions as Obj[];
    assertEquals(options[0].currentValue, "anthropic/claude");
    assertEquals(
      client.updates(sessionId).filter((item) =>
        item.sessionUpdate === "config_option_update"
      ).length,
      1,
    );
  });
});

Deno.test("a prompt streams text and tools, then answers with usage", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    api.onPrompt = (input) =>
      api.emit(...completedTurn(input.sessionID, input.id!, "Hi there"));
    const response = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "hello" }],
    });
    assertEquals(response.result, {
      stopReason: "end_turn",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 17,
        cachedReadTokens: 2,
      },
      _meta: {},
    });
    const prompt = api.called("prompt")[0] as Obj;
    assertEquals(prompt.text, "hello");
    assertEquals(prompt.delivery, "steer");
    assert(String(prompt.id).startsWith("msg_"));

    const updates = client.updates(sessionId).map((update) =>
      update.sessionUpdate
    );
    assertEquals(updates, [
      "available_commands_update",
      "agent_message_chunk",
      "tool_call",
      "tool_call_update",
      "tool_call_update",
      "usage_update",
    ]);
    const tool = client.updates(sessionId).filter((update) =>
      update.sessionUpdate === "tool_call_update"
    ).at(-1)!;
    assertEquals(tool.toolCallId, "call_1");
    assertEquals(tool.status, "completed");
    const usage = client.updates(sessionId).at(-1)!;
    assertEquals(usage.used, 17);
    assertEquals(usage.size, 200_000);
    // Usage is reported before the prompt answers.
    const usageFrame = client.frames.find((frame) =>
      ((frame.params as Obj | undefined)?.update as Obj | undefined) === usage
    )!;
    assert(client.frames.indexOf(usageFrame) < client.frames.indexOf(response));
  });
});

Deno.test("a turn stays open until a subagent it started returns and its parent answers", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    const step = (sessionID: string, messageID: string, finish: string) =>
      event("session.step.ended", {
        sessionID,
        assistantMessageID: messageID,
        finish,
        cost: 0,
        tokens: {
          input: 1,
          output: 1,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      });
    const text = (sessionID: string, messageID: string, delta: string) =>
      event("session.text.delta", {
        sessionID,
        assistantMessageID: messageID,
        ordinal: 0,
        delta,
      });
    api.onPrompt = (input) => {
      const root = input.sessionID;
      api.emit(
        event("session.execution.started", { sessionID: root }),
        event("session.inbox.delivered", {
          sessionID: root,
          inboxID: input.id!,
        }),
        event("session.tool.input.started", {
          sessionID: root,
          assistantMessageID: "msg_a",
          id: "call_task",
          name: "subagent",
        }),
        event("session.created", {
          sessionID: "ses_child",
          parentID: root,
          title: "Reply with PONG",
        }),
        event("session.tool.success", {
          sessionID: root,
          assistantMessageID: "msg_a",
          id: "call_task",
          content: [{ type: "text", text: "working in the background" }],
          metadata: { sessionID: "ses_child", status: "running" },
          executed: true,
        }),
        text(root, "msg_a", "Launched; I will report back."),
        step(root, "msg_a", "stop"),
        // The parent goes idle before its child has even started.
        event("session.execution.succeeded", { sessionID: root }),
      );
      setTimeout(() =>
        api.emit(
          event("session.execution.started", { sessionID: "ses_child" }),
          text("ses_child", "msg_c", "PONG"),
          event("session.execution.succeeded", { sessionID: "ses_child" }),
          // OpenCode wakes the parent with the child's result.
          event("session.execution.started", { sessionID: root }),
          text(root, "msg_b", "It replied PONG."),
          step(root, "msg_b", "stop"),
          event("session.execution.succeeded", { sessionID: root }),
        ), 20);
    };
    const response = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "delegate" }],
    });
    assertEquals((response.result as Obj).stopReason, "end_turn");
    const updates = client.updates(sessionId);
    const said = updates.filter((update) =>
      update.sessionUpdate === "agent_message_chunk"
    ).map((update) => [
      (update.content as Obj).text,
      ((update._meta as Obj | undefined)?.["opencode/child-session"] as
        | Obj
        | undefined)?.id ?? null,
    ]);
    assertEquals(said, [
      ["Launched; I will report back.", null],
      ["PONG", "ses_child"],
      ["It replied PONG.", null],
    ]);
    const returned = updates.filter((update) =>
      update.toolCallId === "call_task" &&
      ((update.rawOutput as Obj | undefined)?.metadata as Obj | undefined)
          ?.status === "completed"
    );
    assertEquals(returned.length, 1);
  });
});

Deno.test("events of earlier work are not attributed to the new prompt", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    api.onPrompt = (input) => {
      api.emit(
        // Still from whatever ran before this prompt was delivered.
        event("session.text.delta", {
          sessionID: input.sessionID,
          assistantMessageID: "msg_old",
          ordinal: 0,
          delta: "stale",
        }),
        event("session.execution.succeeded", { sessionID: input.sessionID }),
        ...completedTurn(input.sessionID, input.id!, "fresh"),
      );
    };
    await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "go" }],
    });
    const texts = client.updates(sessionId).filter((update) =>
      update.sessionUpdate === "agent_message_chunk"
    ).map((update) => (update.content as Obj).text);
    assertEquals(texts, ["fresh"]);
  });
});

Deno.test("a permission ask goes to the client and its answer to OpenCode", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    api.onPrompt = (input) => {
      const [delivered, started, step, , toolStarted, called] = completedTurn(
        input.sessionID,
        input.id!,
        "",
      );
      api.emit(delivered, started, step, toolStarted, called);
      api.emit(event("permission.asked", {
        id: "per_1",
        sessionID: input.sessionID,
        action: "read",
        resources: ["README.md"],
        save: ["README.md"],
        source: { type: "tool", id: "call_1" },
      }));
    };
    api.calls.length = 0;
    const answered = client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "read it" }],
    });
    const asked = await client.waitFor((frame) =>
      frame.method === "session/request_permission"
    );
    const params = asked.params as Obj;
    assertEquals(params.sessionId, sessionId);
    assertEquals((params.toolCall as Obj).toolCallId, "call_1");
    assertEquals(
      (params.options as Obj[]).map((option) => option.kind),
      ["allow_once", "allow_always", "reject_once"],
    );
    while (api.called("replyPermission").length === 0) {
      await new Promise((done) => setTimeout(done, 5));
    }
    assertEquals(api.called("replyPermission"), [{
      sessionID: sessionId,
      requestID: "per_1",
      decision: "once",
    }]);
    api.emit(...completedTurn(sessionId, "msg_unused", "").slice(6));
    const response = await answered;
    assertEquals((response.result as Obj).stopReason, "end_turn");
  });
});

Deno.test("cancel interrupts the turn, which answers cancelled", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    api.onPrompt = (input) =>
      api.emit(
        event("session.inbox.delivered", {
          sessionID: input.sessionID,
          inboxID: input.id,
        }),
        event("session.execution.started", { sessionID: input.sessionID }),
      );
    api.onInterrupt = (sessionID) =>
      api.emit(event("session.execution.interrupted", { sessionID }));
    const answered = client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "long job" }],
    });
    while (api.called("prompt").length === 0) {
      await new Promise((done) => setTimeout(done, 5));
    }
    client.notify("session/cancel", { sessionId });
    const response = await answered;
    assertEquals((response.result as Obj).stopReason, "cancelled");
    assertEquals(api.called("interrupt"), [sessionId]);
  });
});

Deno.test("a turn whose end was missed during a reconnect is settled from the session", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    api.onPrompt = (input) => {
      api.emit(
        event("session.inbox.delivered", {
          sessionID: input.sessionID,
          inboxID: input.id,
        }),
        event("session.execution.started", { sessionID: input.sessionID }),
      );
      setTimeout(() => {
        // The end happened while the stream was down.
        api.sessions.set(
          input.sessionID,
          session(input.sessionID, CWD, { outcome: "succeeded" }),
        );
        api.active = {};
        api.disconnect();
      }, 20);
    };
    const response = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "go" }],
    });
    assertEquals((response.result as Obj).stopReason, "end_turn");
  });
});

Deno.test("session/load attaches without replaying history", async () => {
  await withClient(async (client, api) => {
    api.sessions.set("ses_old", session("ses_old", CWD, { title: "Old work" }));
    const response = await client.request("session/load", {
      sessionId: "ses_old",
      cwd: CWD,
      mcpServers: [],
    });
    assertEquals(((response.result as Obj).configOptions as Obj[]).length, 3);
    await client.waitFor((frame) =>
      ((frame.params as Obj | undefined)?.update as Obj | undefined)
        ?.sessionUpdate === "available_commands_update"
    );
    assertEquals(
      client.updates("ses_old").map((update) => update.sessionUpdate),
      ["available_commands_update"],
    );
    assertEquals(api.called("listMessages"), []);
  });
});

Deno.test("an unknown session answers the exact message Ora recovers from", async () => {
  await withClient(async (client) => {
    const load = await client.request("session/load", {
      sessionId: "ses_gone",
      cwd: CWD,
      mcpServers: [],
    });
    assertEquals((load.error as Obj).message, "session not found");
    const prompt = await client.request("session/prompt", {
      sessionId: "ses_unattached",
      prompt: [{ type: "text", text: "hi" }],
    });
    assertEquals((prompt.error as Obj).message, "session not found");
  });
});

Deno.test("session/list maps OpenCode's sessions", async () => {
  await withClient(async (client, api) => {
    api.sessions.set("ses_a", session("ses_a", CWD, { title: "Named" }));
    api.sessions.set("ses_b", session("ses_b", CWD));
    const response = await client.request("session/list", { cwd: CWD });
    assertEquals(response.result, {
      sessions: [
        {
          sessionId: "ses_a",
          cwd: CWD,
          title: "Named",
          updatedAt: new Date(1_700_000_100_000).toISOString(),
        },
        {
          sessionId: "ses_b",
          cwd: CWD,
          title: `New session - ${new Date(1_700_000_000_000).toISOString()}`,
          updatedAt: new Date(1_700_000_100_000).toISOString(),
        },
      ],
    });
  });
});

Deno.test("closing an unprompted session removes it; delete always does", async () => {
  await withClient(async (client, api) => {
    const unused = await newSession(client);
    await client.request("session/close", { sessionId: unused });
    assertEquals(api.sessions.has(unused), false);

    const used = await newSession(client);
    api.onPrompt = (input) =>
      api.emit(...completedTurn(input.sessionID, input.id!, "ok"));
    await client.request("session/prompt", {
      sessionId: used,
      prompt: [{ type: "text", text: "hi" }],
    });
    await client.request("session/close", { sessionId: used });
    assertEquals(api.sessions.has(used), true);

    const response = await client.request("session/delete", {
      sessionId: used,
    });
    assertEquals(response.result, {});
    assertEquals(api.sessions.has(used), false);
  });
});

Deno.test("a slash command runs the workspace command; /compact compacts", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    const review = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/review src" }],
    });
    assertEquals((review.result as Obj).stopReason, "end_turn");
    assertEquals(api.called("command"), [{
      sessionID: sessionId,
      name: "review",
      text: "src",
      files: [],
      delivery: "steer",
    }]);

    api.onPrompt = (input) =>
      api.emit(
        event("session.inbox.delivered", {
          sessionID: input.sessionID,
          inboxID: input.id,
        }),
        event("session.compaction.started", {
          sessionID: input.sessionID,
          inputID: input.id,
          reason: "manual",
        }),
        event("session.compaction.ended", {
          sessionID: input.sessionID,
          reason: "manual",
        }),
        event("session.execution.succeeded", { sessionID: input.sessionID }),
      );
    await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/compact" }],
    });
    assertEquals(api.called("compact").length, 1);
    const markers = client.updates(sessionId).filter((update) =>
      update.sessionUpdate === "session_info_update"
    ).map((update) =>
      ((update._meta as Obj)["opencode/compaction"] as Obj).status
    );
    assertEquals(markers, ["started", "completed"]);
  });
});

Deno.test("images reach OpenCode as data URLs", async () => {
  await withClient(async (client, api) => {
    const sessionId = await newSession(client);
    api.onPrompt = (input) =>
      api.emit(...completedTurn(input.sessionID, input.id!, "seen"));
    await client.request("session/prompt", {
      sessionId,
      prompt: [
        { type: "text", text: "what is this" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
    });
    assertEquals((api.called("prompt")[0] as Obj).files, [{
      uri: "data:image/png;base64,iVBORw0KGgo=",
      name: "image",
    }]);
  });
});

Deno.test("an unknown method is reported, not dropped", async () => {
  await withClient(async (client) => {
    const response = await client.request("session/unknown_thing", {});
    assertEquals((response.error as Obj).code, -32601);
  });
});
