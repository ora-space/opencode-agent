import { assertEquals, assertRejects } from "@std/assert";
import {
  AGENT_METHODS,
  type AgentDiscoveryContext,
  type HostChildProcess,
  type HostChildProcessOptions,
  type HostProcesses,
} from "@ora-space/plugin-sdk";
import { AGENT_METHOD_ROUTES } from "../src/base/agent-plugin.ts";
import { Catalogs } from "../src/adapter/catalog.ts";
import { SERVE_ARGS } from "../src/adapter/opencode2/server-host.ts";
import {
  type CatalogSource,
  discoverForRoute,
  discoverOpenCode,
  invalidateOpenCodeDiscovery,
  oneShotSource,
} from "../src/handlers/discovery.ts";
import { FakeApi } from "./adapter/fake-api.ts";

/** What the catalog of {@link FakeApi} discovers as. */
const MODELS = [
  { id: "anthropic/claude", displayName: "Anthropic / Claude", default: true },
  { id: "openai/gpt", displayName: "OpenAI / GPT", default: false },
];
const COMMANDS = [
  { name: "review", description: "Review changes" },
  { name: "compact", description: "Compact the session" },
  { name: "pdf", description: "Read PDFs" },
];

Deno.test("models and commands are the ones a new session would offer", async () => {
  const discovery = await discoverOpenCode(
    liveSource(new FakeApi()),
    withCommands(uniqueWorkspace()),
    true,
  );
  assertEquals(discovery, { models: MODELS, commands: COMMANDS });
});

Deno.test("a models-only discovery returns no commands", async () => {
  const discovery = await discoverOpenCode(
    liveSource(new FakeApi()),
    modelsOnly(uniqueWorkspace()),
    true,
  );
  assertEquals(discovery, { models: MODELS });
});

Deno.test("discovery without a workspace is refused rather than guessed", () => {
  const error = (() => {
    try {
      discoverOpenCode(liveSource(new FakeApi()), modelsOnly(""), true);
      return undefined;
    } catch (thrown) {
      return thrown as { code?: number };
    }
  })();
  assertEquals(error?.code, -32602);
});

Deno.test("the plugin serves agent/discover, and no Effect contract", async () => {
  // The SDK answers agent/list_models from the same method for hosts that only know that name.
  assertEquals(AGENT_METHOD_ROUTES.onDiscover, AGENT_METHODS.discover);
  const sources = await Promise.all(
    ["../src/main.ts", "../src/base/agent-plugin.ts", "../src/handlers/acp.ts"]
      .map((path) => Deno.readTextFile(new URL(path, import.meta.url))),
  );
  for (const source of sources) {
    assertEquals(/effect/i.test(source), false);
  }
});

Deno.test("without a running agent, a one-shot server answers and is stopped", async () => {
  const spawns: HostChildProcessOptions[] = [];
  const kills = { count: 0 };
  const cwd = uniqueWorkspace();
  const discovery = await discoverOpenCode(
    oneShotSource(fakeProcesses(spawns, kills), () => new FakeApi()),
    withCommands(cwd),
    false,
  );
  assertEquals(discovery, { models: MODELS, commands: COMMANDS });
  assertEquals(spawns.map((spawn) => [spawn.args, spawn.cwd]), [[
    SERVE_ARGS,
    cwd,
  ]]);
  assertEquals(kills.count, 1);
});

Deno.test("a one-shot answer is reused until it expires or its workspace changes", async () => {
  const spawns: HostChildProcessOptions[] = [];
  const source = oneShotSource(fakeProcesses(spawns), () => new FakeApi());
  const [cwd, other] = [uniqueWorkspace(), uniqueWorkspace()];
  await discoverOpenCode(source, modelsOnly(cwd), false);
  await discoverOpenCode(source, modelsOnly(cwd), false);
  assertEquals(spawns.length, 1, "reused");
  await discoverOpenCode(source, withCommands(cwd), false);
  assertEquals(spawns.length, 2, "commands are a different question");
  await discoverOpenCode(source, modelsOnly(other), false);
  invalidateOpenCodeDiscovery(cwd);
  await discoverOpenCode(source, modelsOnly(cwd), false);
  await discoverOpenCode(source, modelsOnly(other), false);
  assertEquals(
    spawns.length,
    4,
    "only the invalidated workspace is asked again",
  );

  const now = Date.now;
  Date.now = () => now() + 6 * 60_000;
  try {
    await discoverOpenCode(source, modelsOnly(other), false);
    assertEquals(spawns.length, 5, "expired");
  } finally {
    Date.now = now;
  }
});

Deno.test("a failed discovery is not reused", async () => {
  let calls = 0;
  const source: CatalogSource = () => {
    calls += 1;
    return calls === 1
      ? Promise.reject(new Error("provider still loading"))
      : new Catalogs(new FakeApi()).get("/x");
  };
  const cwd = uniqueWorkspace();
  await assertRejects(() => discoverOpenCode(source, modelsOnly(cwd), false));
  const discovery = await discoverOpenCode(source, modelsOnly(cwd), false);
  assertEquals(discovery, { models: MODELS });
});

Deno.test("a running agent's catalog answers, so the user's latest login shows at once", async () => {
  const api = new FakeApi();
  const catalogs = new Catalogs(api);
  const spawns: HostChildProcessOptions[] = [];
  const cwd = uniqueWorkspace();
  const first = await discoverForRoute(
    undefined,
    catalogs,
    fakeProcesses(spawns),
    modelsOnly(cwd),
  );
  assertEquals(first, { models: MODELS });
  api.models = api.models.slice(1);
  await catalogs.reload(cwd);
  const second = await discoverForRoute(
    undefined,
    catalogs,
    fakeProcesses(spawns),
    modelsOnly(cwd),
  );
  assertEquals(second, {
    models: [{ id: "openai/gpt", displayName: "OpenAI / GPT", default: true }],
  });
  assertEquals(spawns.length, 0);
});

Deno.test("a platform route answers its frozen model, without commands or a server", async () => {
  const spawns: HostChildProcessOptions[] = [];
  const discovery = await discoverForRoute(
    { id: "ora-model/vendor/model", name: "Vendor Model" },
    undefined,
    fakeProcesses(spawns),
    withCommands(uniqueWorkspace()),
  );
  assertEquals(discovery, {
    models: [{
      id: "ora-model/vendor/model",
      displayName: "Vendor Model",
      default: true,
    }],
  });
  assertEquals(spawns.length, 0);
});

Deno.test("discovery before activation is a plugin bug, not an empty answer", async () => {
  await assertRejects(
    async () =>
      await discoverForRoute(
        undefined,
        undefined,
        undefined,
        modelsOnly(uniqueWorkspace()),
      ),
    Error,
    "before activation",
  );
});

Deno.test("starting or stopping the agent drops its workspace's answers", async () => {
  // The entrypoint does this on agent/start and agent/stop; read as text, since importing it
  // would start serving the host.
  const entrypoint = await Deno.readTextFile(
    new URL("../src/main.ts", import.meta.url),
  );
  for (const hook of ["override onStart", "override onStop"]) {
    const body = entrypoint.slice(entrypoint.indexOf(hook));
    assertEquals(
      body.slice(0, body.indexOf("};")).includes(
        "invalidateOpenCodeDiscovery(",
      ),
      true,
      hook,
    );
  }
});

let workspaces = 0;

function uniqueWorkspace(): string {
  workspaces += 1;
  return `/workspace-${workspaces}`;
}

function liveSource(api: FakeApi): CatalogSource {
  const catalogs = new Catalogs(api);
  return (cwd) => catalogs.get(cwd);
}

/** A discovery that wants only models, as `agent/list_models` asks. */
function modelsOnly(cwd: string): AgentDiscoveryContext {
  return { cwd, includeCommands: false, deadline: Date.now() + 30_000 };
}

/** A discovery that wants commands too, as a chat surface asks. */
function withCommands(cwd: string): AgentDiscoveryContext {
  return { cwd, includeCommands: true, deadline: Date.now() + 30_000 };
}

/** A host that spawns `opencode serve` stand-ins, which report themselves ready at once. */
function fakeProcesses(
  spawns: HostChildProcessOptions[] = [],
  kills: { count: number } = { count: 0 },
): HostProcesses {
  return {
    spawn(options) {
      spawns.push(options);
      let stdout: ReadableStreamDefaultController<Uint8Array> | undefined;
      let ended: (() => void) | undefined;
      let open = true;
      const child: HostChildProcess = {
        pid: 1234,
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
          start: (controller) => controller.close(),
        }),
        exited: new Promise((resolve) => {
          ended = () => resolve({ code: 0, signal: null });
        }),
        write: () => Promise.resolve(),
        closeStdin: () => Promise.resolve(),
        kill: () => {
          kills.count += 1;
          if (open) {
            open = false;
            stdout?.close();
            ended?.();
          }
          return Promise.resolve();
        },
      };
      return Promise.resolve(child);
    },
  };
}
