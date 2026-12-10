import { assertEquals, assertRejects } from "@std/assert";
import {
  AGENT_UNUSABLE,
  type AgentModelContext,
  createLogger,
  createStderrLogSink,
  type HostChildProcessOptions,
  HostRequestError,
  INVALID_PARAMS,
  type JsonValue,
} from "@ora-space/plugin-sdk";
import { bundledBinaryPath } from "../src/services/bundled-binary.ts";
import { BIN_OVERRIDE_ENV } from "../src/services/command.ts";
import { installLogger } from "../src/services/log.ts";
import { startOpenCode } from "../src/handlers/lifecycle.ts";
import { modelRoute } from "../src/services/model-route.ts";
import {
  OpenCodeClient,
  type SpawnedProcess,
} from "../src/services/opencode-client.ts";
import { SERVE_ARGS } from "../src/adapter/opencode2/server-host.ts";
import { event, FakeApi, model } from "./adapter/fake-api.ts";

const TOKEN = "synthetic-temporary-token";
const CONFIG = "/session/home/.config";

/** The frozen context a Node hands this plugin for one platform-model execution. */
function context(
  overrides: Partial<AgentModelContext["configuration"]> = {},
): AgentModelContext {
  return {
    configuration: {
      pluginId: "official/ora-space.opencode",
      pluginVersion: "0.7.0",
      target: "x86_64-unknown-linux-gnu",
      packageSha256: "a".repeat(64),
      schemaVersion: 2,
      declarationFingerprint: "b".repeat(64),
      adapterVersion: 1,
      configurationRevision: 3,
      settingsJson: "{}",
      protocol: "openai-completions",
      model: {
        id: "team/model",
        name: "Team model",
        contextWindow: 32768,
        maxTokens: 1024,
      },
      ...overrides,
    },
    proxyBaseUrl: "https://gateway.internal/runtime/openai/v1",
    token: TOKEN,
  };
}

Deno.test("the frozen model becomes the one OpenCode provider the Node used to write", () => {
  const route = modelRoute(context(), CONFIG);
  assertEquals(route.applied, {
    adapterVersion: 1,
    declarationFingerprint: "b".repeat(64),
    configurationRevision: 3,
  });
  const { OPENCODE_CONFIG_CONTENT, ...environment } = route.environment;
  assertEquals(environment, {
    ORA_MODEL_ACCESS_TOKEN: TOKEN,
    OPENCODE_CONFIG_DIR: CONFIG,
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_CONFIG_PROJECT_DISABLE: "true",
    OPENCODE_CONFIG: "",
    OPENCODE_MODELS_URL: "",
    OPENCODE_MODELS_PATH: "",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
  });
  assertEquals(JSON.parse(OPENCODE_CONFIG_CONTENT), {
    $schema: "https://opencode.ai/config.json",
    model: "ora-model/team/model",
    small_model: "ora-model/team/model",
    enabled_providers: ["ora-model"],
    provider: {
      "ora-model": {
        npm: "@ai-sdk/openai-compatible",
        name: "Ora model gateway",
        options: {
          baseURL: "https://gateway.internal/runtime/openai/v1",
          apiKey: "{env:ORA_MODEL_ACCESS_TOKEN}",
        },
        models: {
          "team/model": {
            name: "Team model",
            limit: { context: 32768, output: 1024 },
          },
        },
      },
    },
  });
  // The configuration text names the variable, so serializing it never persists the token.
  assertEquals(OPENCODE_CONFIG_CONTENT.includes(TOKEN), false);
});

Deno.test("Anthropic Messages selects the bundled Anthropic provider", () => {
  const route = modelRoute(
    context({ protocol: "anthropic-messages" }),
    CONFIG,
  );
  assertEquals(
    JSON.parse(route.environment.OPENCODE_CONFIG_CONTENT).provider["ora-model"]
      .npm,
    "@ai-sdk/anthropic",
  );
});

Deno.test("configurations this release cannot apply are refused without echoing the token", () => {
  const cases: [AgentModelContext, string][] = [
    [context({ settingsJson: '{"model":"other"}' }), CONFIG],
    [context({ settingsJson: "[]" }), CONFIG],
    [{ ...context(), proxyBaseUrl: "http://gateway.internal/v1" }, CONFIG],
    [{ ...context(), proxyBaseUrl: "https://u:p@gateway.internal/v1" }, CONFIG],
    [context(), ""],
  ];
  for (const [input, directory] of cases) {
    let caught: unknown;
    try {
      modelRoute(input, directory);
    } catch (error) {
      caught = error;
    }
    assertEquals((caught as { code?: number }).code, INVALID_PARAMS);
    assertEquals(String((caught as Error).message).includes(TOKEN), false);
  }
});

Deno.test("a platform start runs the server with its route and confirms it, and a restart keeps it", async () => {
  const server = new ScriptedServer();
  const client = new OpenCodeClient({
    spawn: (args, cwd, env) => server.spawn(args, cwd, env),
    api: () => new FakeApi(),
  });
  const applied = await startOpenCode(client, {
    cwd: "/workspace",
    hostVersion: "1.0.0",
    modelContext: context(),
  }, CONFIG);
  assertEquals(applied, modelRoute(context(), CONFIG).applied);
  await client.start("/workspace");
  assertEquals(server.environments.map(withoutPassword), [
    { ...modelRoute(context(), CONFIG).environment },
    { ...modelRoute(context(), CONFIG).environment },
  ]);
  // Each generation's loopback server answers only to the password it was started with.
  for (const env of server.environments) {
    assertEquals(env.OPENCODE_SERVER_PASSWORD.length >= 32, true);
  }
  assertEquals(server.spawns[0], { args: SERVE_ARGS, cwd: "/workspace" });
  await client.stop();
});

Deno.test("a local start keeps OpenCode's own configuration and confirms nothing", async () => {
  const server = new ScriptedServer();
  const client = new OpenCodeClient({
    spawn: (args, cwd, env) => server.spawn(args, cwd, env),
    api: () => new FakeApi(),
  });
  const applied = await startOpenCode(client, {
    cwd: "/workspace",
    hostVersion: "1.0.0",
  }, undefined);
  assertEquals(server.environments.map(withoutPassword), [{}]);
  assertEquals(applied, undefined);
  await client.stop();
});

Deno.test("a platform start without a private configuration root is refused before spawning", async () => {
  const server = new ScriptedServer();
  const client = new OpenCodeClient({
    spawn: (args, cwd, env) => server.spawn(args, cwd, env),
    api: () => new FakeApi(),
  });
  const error = await assertRejects(() =>
    startOpenCode(client, {
      cwd: "/workspace",
      hostVersion: "1.0.0",
      modelContext: context(),
    }, undefined)
  );
  assertEquals((error as { code?: number }).code, INVALID_PARAMS);
  assertEquals(server.spawns.length, 0);
});

Deno.test("inherited OpenCode configuration variables cannot reach the route", async () => {
  const inherited = {
    OPENCODE_CONFIG: "/home/user/elsewhere.json",
    OPENCODE_CONFIG_PROJECT_DISABLE: "false",
    OPENCODE_MODELS_URL: "https://models.invalid",
    OPENCODE_MODELS_PATH: "/home/user/models.json",
  };
  const server = new ScriptedServer();
  const client = new OpenCodeClient({
    spawn: (args, cwd, env) => server.spawn(args, cwd, env),
    api: () => new FakeApi(),
  });
  await startOpenCode(client, {
    cwd: "/workspace",
    hostVersion: "1.0.0",
    modelContext: context(),
  }, CONFIG);
  // The host merges the spawn environment over its own, so each inherited value is overridden.
  const effective = { ...inherited, ...server.environments[0] };
  assertEquals(effective.OPENCODE_CONFIG, "");
  assertEquals(effective.OPENCODE_CONFIG_PROJECT_DISABLE, "true");
  assertEquals(effective.OPENCODE_MODELS_URL, "");
  assertEquals(effective.OPENCODE_MODELS_PATH, "");
  await client.stop();
});

Deno.test("a client cannot re-authenticate or reroute the frozen provider", async () => {
  const { client, forwarded, api } = await platformClient();
  for (
    const [id, method] of [
      [11, "authenticate"],
      [12, "logout"],
      [13, "providers/set"],
      [14, "providers/disable"],
    ] as const
  ) {
    client.writeAcp({ jsonrpc: "2.0", id, method, params: {} });
  }
  client.writeAcp({ jsonrpc: "2.0", method: "providers/disable" });
  assertEquals(api.calls, []);
  assertEquals(
    forwarded.map((frame) => (frame as { id: number }).id),
    [11, 12, 13, 14],
  );
  for (const frame of forwarded) {
    assertEquals((frame as { error: { code: number } }).error.code, -32601);
  }
  await client.stop();
});

Deno.test("a client can only ever select the frozen model", async () => {
  const { client, forwarded } = await platformClient();
  const select = (id: number, value: string): JsonValue => ({
    jsonrpc: "2.0",
    id,
    method: "session/set_config_option",
    params: { sessionId: "ses_none", configId: "model", value },
  });
  client.writeAcp(select(1, "openai/gpt-5"));
  client.writeAcp({
    jsonrpc: "2.0",
    id: 2,
    method: "session/set_model",
    params: { sessionId: "ses_none", modelId: "ora-model/other" },
  });
  // The frozen model, also with an effort variant, and every other option reach the agent, which
  // answers for itself: here, that no such session is attached.
  client.writeAcp(select(3, "ora-model/team/model"));
  client.writeAcp(select(4, "ora-model/team/model/high"));
  client.writeAcp({
    jsonrpc: "2.0",
    id: 5,
    method: "session/set_config_option",
    params: { sessionId: "ses_none", configId: "mode", value: "plan" },
  });
  await waitFor(() => forwarded.length === 5);
  const byId = (id: number) =>
    forwarded.find((frame) => (frame as { id: number }).id === id);
  const fixed = {
    code: -32602,
    message: "this execution is fixed to the model ora-model/team/model",
  };
  assertEquals(byId(1), { jsonrpc: "2.0", id: 1, error: fixed });
  assertEquals(byId(2), { jsonrpc: "2.0", id: 2, error: fixed });
  for (const id of [3, 4, 5]) {
    assertEquals(
      (byId(id) as { error: { message: string } }).error.message,
      "session not found",
    );
  }
  await client.stop();
});

Deno.test("a local start serves every ACP frame unguarded", async () => {
  const server = new ScriptedServer();
  const forwarded: JsonValue[] = [];
  const client = new OpenCodeClient({
    spawn: (args, cwd, env) => server.spawn(args, cwd, env),
    api: () => new FakeApi(),
    onAcpFrame: (frame) => forwarded.push(frame),
  });
  await startOpenCode(
    client,
    { cwd: "/workspace", hostVersion: "1.0.0" },
    CONFIG,
  );
  client.writeAcp({
    jsonrpc: "2.0",
    id: 1,
    method: "authenticate",
    params: {},
  });
  await waitFor(() => forwarded.length === 1);
  assertEquals(forwarded, [{ jsonrpc: "2.0", id: 1, result: {} }]);
  await client.stop();
});

Deno.test("a platform route spawns only the bundled CLI, ignoring an override and PATH", async () => {
  const spawns: HostChildProcessOptions[] = [];
  const client = new OpenCodeClient();
  client.attachProcesses({
    spawn: (options) => {
      spawns.push(options);
      return Promise.reject(
        new HostRequestError("package_command_missing", "not in this package"),
      );
    },
  });
  const previous = Deno.env.get(BIN_OVERRIDE_ENV);
  Deno.env.set(BIN_OVERRIDE_ENV, "/usr/local/bin/opencode");
  try {
    const error = await assertRejects(() =>
      startOpenCode(client, {
        cwd: "/workspace",
        hostVersion: "1.0.0",
        modelContext: context(),
      }, CONFIG)
    );
    // Not retried as a missing install: the package itself cannot serve a platform route.
    assertEquals((error as { code?: number }).code, AGENT_UNUSABLE);
  } finally {
    if (previous === undefined) Deno.env.delete(BIN_OVERRIDE_ENV);
    else Deno.env.set(BIN_OVERRIDE_ENV, previous);
  }
  assertEquals(spawns.length, 1);
  assertEquals(spawns[0].packageCommand, bundledBinaryPath());
  assertEquals(Object.hasOwn(spawns[0], "command"), false);
  assertEquals(spawns[0].args, SERVE_ARGS);
});

Deno.test("every model selector the agent reports offers only the frozen model", async () => {
  const { client, forwarded } = await platformClient();
  assertEquals(client.frozenModel, {
    id: "ora-model/team/model",
    name: "Team model",
  });
  client.writeAcp({
    jsonrpc: "2.0",
    id: 1,
    method: "session/new",
    params: { cwd: WORKSPACE, mcpServers: [] },
  });
  await waitFor(() => forwarded.length >= 1);
  const result = (forwarded[0] as {
    result: { configOptions: Array<{ id: string } & Record<string, unknown>> };
  }).result;
  const model = result.configOptions.find((option) => option.id === "model");
  assertEquals(model, {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "ora-model/team/model",
    options: [{ value: "ora-model/team/model", name: "Team model" }],
  });
  await client.stop();
});

Deno.test("agent errors reach Ora with their code but without provider text", async () => {
  const { client, forwarded, api } = await platformClient();
  client.writeAcp({
    jsonrpc: "2.0",
    id: 1,
    method: "session/new",
    params: { cwd: WORKSPACE, mcpServers: [] },
  });
  await waitFor(() => forwarded.length >= 1);
  const sessionId = (forwarded[0] as { result: { sessionId: string } }).result
    .sessionId;
  api.onPrompt = (input) =>
    api.emit(
      event("session.inbox.delivered", {
        sessionID: input.sessionID,
        inboxID: input.id,
      }),
      event("session.execution.failed", {
        sessionID: input.sessionID,
        error: {
          type: "provider.api",
          message: "401 from https://other.invalid: bad key",
        },
      }),
    );
  client.writeAcp({
    jsonrpc: "2.0",
    id: 2,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
  });
  await waitFor(() =>
    forwarded.some((frame) => (frame as { id?: number }).id === 2)
  );
  assertEquals(
    forwarded.find((frame) => (frame as { id?: number }).id === 2),
    {
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: -32603,
        message: "The OpenCode agent could not complete the request",
      },
    },
  );
  await client.stop();
});

Deno.test("the token and gateway address never leave the server's output", async () => {
  const records: string[] = [];
  installLogger(createLogger({ write: (line) => records.push(line) }));
  try {
    const { client, forwarded, api, server } = await platformClient();
    client.writeAcp({
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: WORKSPACE, mcpServers: [] },
    });
    await waitFor(() => forwarded.length >= 1);
    const sessionId = (forwarded[0] as { result: { sessionId: string } })
      .result.sessionId;
    api.onPrompt = (input) =>
      api.emit(
        event("session.inbox.delivered", {
          sessionID: input.sessionID,
          inboxID: input.id,
        }),
        event("session.text.delta", {
          sessionID: input.sessionID,
          assistantMessageID: "msg_a",
          ordinal: 0,
          delta:
            `Error calling https://gateway.internal/runtime/openai/v1/chat/completions with ${TOKEN}; gateway.internal unreachable`,
        }),
        event("session.execution.succeeded", { sessionID: input.sessionID }),
      );
    client.writeAcp({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
    });
    server.emitStderr(
      `ERROR service=llm url=https://gateway.internal/runtime/openai/v1 key=${TOKEN}`,
    );
    await waitFor(() =>
      forwarded.some((frame) => (frame as { id?: number }).id === 2) &&
      records.some((record) => record.includes("service=llm"))
    );
    const text = JSON.stringify(forwarded) + records.join("\n");
    assertEquals(text.includes(TOKEN), false);
    assertEquals(text.includes("gateway.internal"), false);
    const chunk = forwarded.find((frame) =>
      (frame as { params?: { update?: { sessionUpdate?: string } } }).params
        ?.update?.sessionUpdate === "agent_message_chunk"
    ) as { params: { update: { content: { text: string } } } };
    assertEquals(
      chunk.params.update.content.text,
      "Error calling [redacted]/chat/completions with [redacted]; [redacted] unreachable",
    );
    await client.stop();
  } finally {
    installLogger(createLogger(createStderrLogSink()));
  }
});

const WORKSPACE = Deno.build.os === "windows" ? "C:\\workspace" : "/workspace";

/** A client started on the platform route over a scripted server and an in-memory API. */
async function platformClient() {
  const server = new ScriptedServer();
  const api = new FakeApi();
  api.models = [model("ora-model", "team/model", "Team model")];
  api.providers = [{ id: "ora-model", name: "Ora" }];
  api.defaultModelRef = { providerID: "ora-model", id: "team/model" };
  const forwarded: JsonValue[] = [];
  const client = new OpenCodeClient({
    spawn: (args, cwd, env) => server.spawn(args, cwd, env),
    api: () => api,
    onAcpFrame: (frame) => forwarded.push(frame),
  });
  await startOpenCode(client, {
    cwd: WORKSPACE,
    hostVersion: "1.0.0",
    modelContext: context(),
  }, CONFIG);
  await api.connected();
  return { server, client, forwarded, api };
}

function withoutPassword(env: Record<string, string>): Record<string, string> {
  const { OPENCODE_SERVER_PASSWORD: _, ...rest } = env;
  return rest;
}

/** An `opencode serve` stand-in that reports itself ready and prints what a test tells it to. */
class ScriptedServer {
  readonly spawns: Array<{ args: string[]; cwd: string }> = [];
  readonly environments: Record<string, string>[] = [];
  #stderr: ReadableStreamDefaultController<Uint8Array> | undefined;

  spawn(
    args: string[],
    cwd: string,
    env: Record<string, string>,
  ): SpawnedProcess {
    this.spawns.push({ args, cwd });
    this.environments.push(env);
    let ended: (() => void) | undefined;
    let stdout: ReadableStreamDefaultController<Uint8Array> | undefined;
    return {
      pid: 4321,
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream({
        start: (controller) => {
          stdout = controller;
          controller.enqueue(
            new TextEncoder().encode(
              "opencode server listening on http://127.0.0.1:4096\n",
            ),
          );
        },
      }),
      stderr: new ReadableStream({
        start: (controller) => {
          this.#stderr = controller;
        },
      }),
      exited: new Promise((resolve) => {
        ended = () => resolve();
      }),
      kill: () => {
        try {
          stdout?.close();
          this.#stderr?.close();
        } catch {
          // Already closed.
        }
        ended?.();
      },
    };
  }

  /** Writes one diagnostic line to stderr. */
  emitStderr(line: string): void {
    this.#stderr?.enqueue(new TextEncoder().encode(`${line}\n`));
  }
}

/** Polls a condition the client settles asynchronously, failing after a bounded wait. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition was never met");
}
