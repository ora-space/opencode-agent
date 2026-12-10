/**
 * Drives the ACP agent against a real `opencode serve`, end to end over ACP v1 frames, through
 * every method Ora uses.
 *
 * Needs the CLI this plugin bundles and network access for its default free model, so it only
 * runs when `ORA_OPENCODE_SERVE_BIN` names the binary (`deno task test:live`). Each run gets its
 * own XDG directories, so it never reads or migrates the developer's own OpenCode data.
 */
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import type { JsonValue } from "@ora-space/plugin-sdk";
import { OpenCodeAcpAgent } from "../../src/adapter/agent.ts";
import { openCodeApi } from "../../src/adapter/opencode2/api.ts";
import {
  type RunningServer,
  startServer,
} from "../../src/adapter/opencode2/server-host.ts";
import type { SpawnedProcess } from "../../src/services/opencode-client.ts";

const BIN = Deno.env.get("ORA_OPENCODE_SERVE_BIN");
/**
 * Set to `1` to run against the developer's own OpenCode configuration and providers instead of
 * an isolated home with the default free model, which OpenCode rate-limits. The sessions the test
 * creates are deleted again, but they pass through the developer's own history.
 */
const OWN_HOME = Deno.env.get("ORA_OPENCODE_LIVE_OWN_HOME") === "1";
const TURN_TIMEOUT_MS = 180_000;

type Frame = Record<string, JsonValue>;

/** Spawns the binary locally; production goes through the host instead. */
function localSpawn(home: string) {
  return (args: string[], env: Record<string, string>): SpawnedProcess => {
    const child = new Deno.Command(BIN!, {
      args,
      env: {
        ...env,
        ...(OWN_HOME ? {} : {
          XDG_DATA_HOME: join(home, "data"),
          XDG_CONFIG_HOME: join(home, "config"),
          XDG_STATE_HOME: join(home, "state"),
          XDG_CACHE_HOME: join(home, "cache"),
        }),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    return {
      stdin: new WritableStream(),
      stdout: child.stdout,
      stderr: child.stderr,
      pid: child.pid,
      kill: () => {
        try {
          child.kill();
        } catch {
          // Already exited.
        }
      },
      exited: child.status.then(() => {}),
    };
  };
}

/** A minimal Ora: records frames, allows every permission once, and awaits its own responses. */
class TestClient {
  readonly frames: Frame[] = [];
  readonly agent: OpenCodeAcpAgent;
  #nextId = 1;
  #waiters = new Map<number, (frame: Frame) => void>();
  #onUpdate: ((frame: Frame) => void) | undefined;

  constructor(server: RunningServer, version: string) {
    this.agent = new OpenCodeAcpAgent(
      openCodeApi(server.server),
      (frame) => {
        this.#receive(frame as Frame);
        return Promise.resolve();
      },
      { version },
    );
  }

  /** Sends a request; resolves with its result, or rejects with its error. */
  async request(method: string, params: Frame): Promise<Frame> {
    const frame = await this.call(method, params);
    if (frame.error !== undefined) {
      throw new Error(`${method} failed: ${JSON.stringify(frame.error)}`);
    }
    return frame.result as Frame;
  }

  /** Sends a request; resolves with its whole response frame. */
  async call(method: string, params: Frame): Promise<Frame> {
    const id = this.#nextId++;
    let timer: number | undefined;
    const answered = new Promise<Frame>((resolve, reject) => {
      this.#waiters.set(id, resolve);
      timer = setTimeout(
        () => reject(new Error(`${method} timed out`)),
        TURN_TIMEOUT_MS,
      );
    });
    this.agent.receive({ jsonrpc: "2.0", id, method, params });
    try {
      return await answered;
    } finally {
      clearTimeout(timer);
    }
  }

  notify(method: string, params: Frame): void {
    this.agent.receive({ jsonrpc: "2.0", method, params });
  }

  /** Calls back once on the next `session/update`. */
  onNextUpdate(callback: (frame: Frame) => void): void {
    this.#onUpdate = callback;
  }

  updatesOf(kind: string, from = 0): Frame[] {
    return this.frames.slice(from).filter((frame) =>
      frame.method === "session/update" &&
      ((frame.params as Frame).update as Frame).sessionUpdate === kind
    );
  }

  #receive(frame: Frame): void {
    this.frames.push(frame);
    if (frame.method === "session/update" && this.#onUpdate !== undefined) {
      const callback = this.#onUpdate;
      this.#onUpdate = undefined;
      callback(frame);
    }
    if (frame.method === "session/request_permission") {
      const options = (frame.params as Frame).options as Frame[];
      const allow = options.find((option) => option.kind === "allow_once")!;
      queueMicrotask(() =>
        this.agent.receive({
          jsonrpc: "2.0",
          id: frame.id as string,
          result: {
            outcome: { outcome: "selected", optionId: allow.optionId },
          },
        })
      );
      return;
    }
    if (frame.method === undefined && typeof frame.id === "number") {
      this.#waiters.get(frame.id)?.(frame);
    }
  }
}

Deno.test({
  name: "the agent serves Ora's ACP methods against OpenCode 2.x",
  ignore: BIN === undefined,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async (t) => {
    const home = await Deno.makeTempDir({ prefix: "ora-opencode-live-" });
    const workspace = join(home, "ws");
    await Deno.mkdir(workspace);
    // OpenCode lets tools into the system temp directory without asking, so the file read from
    // outside the workspace has to live elsewhere: this repository's own manifest.
    const outsideFile = join(Deno.cwd(), "orax.toml");
    const server = await startServer(localSpawn(home), 60_000);
    const api = openCodeApi(server.server);
    const client = new TestClient(server, await api.version());
    try {
      await client.agent.start();
      const init = await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { session: { configOptions: {} } },
      });
      assertEquals(init.protocolVersion, 1);
      assertEquals((init.agentCapabilities as Frame).loadSession, true);

      const created = await client.request("session/new", {
        cwd: workspace,
        mcpServers: [],
      });
      const sessionId = created.sessionId as string;
      assert(sessionId.startsWith("ses_"), sessionId);

      await t.step(
        "the session reports its selectors and commands",
        async () => {
          const options = created.configOptions as Frame[];
          const model = options.find((option) => option.category === "model")!;
          assert((model.options as Frame[]).length > 0);
          assert(
            (model.options as Frame[]).some((option) =>
              option.value === model.currentValue
            ),
          );
          for (let i = 0; i < 100; i++) {
            if (client.updatesOf("available_commands_update").length > 0) break;
            await new Promise((done) => setTimeout(done, 20));
          }
          const commands = client.updatesOf("available_commands_update")[0];
          const names = (((commands.params as Frame).update as Frame)
            .availableCommands as Frame[]).map((command) => command.name);
          assert(names.includes("compact"), JSON.stringify(names));
        },
      );

      await t.step("switching mode answers the full selectors", async () => {
        const answer = await client.request("session/set_config_option", {
          sessionId,
          configId: "mode",
          value: "plan",
        });
        const mode = (answer.configOptions as Frame[]).find((option) =>
          option.id === "mode"
        )!;
        assertEquals(mode.currentValue, "plan");
        await client.request("session/set_config_option", {
          sessionId,
          configId: "mode",
          value: "build",
        });
      });

      await t.step(
        "a text turn ends with end_turn and reports usage",
        async () => {
          const before = client.frames.length;
          const answer = await client.request("session/prompt", {
            sessionId,
            prompt: [{
              type: "text",
              text: "Reply with exactly the word OK and nothing else.",
            }],
          });
          assertEquals(answer.stopReason, "end_turn");
          assert(((answer.usage as Frame).totalTokens as number) > 0);
          assert(client.updatesOf("agent_message_chunk", before).length > 0);
          assertEquals(client.updatesOf("usage_update", before).length, 1);
        },
      );

      await t.step("a tool that needs permission asks the client", async () => {
        // OpenCode's default policy lets this read through, so the session is told to ask first.
        await api.updateSession({
          sessionID: sessionId,
          permissions: [{ action: "read", resource: "*", effect: "ask" }],
        });
        const before = client.frames.length;
        const answer = await client.request("session/prompt", {
          sessionId,
          prompt: [{
            type: "text",
            text:
              `Use your read tool to read ${outsideFile} and reply with its first line only.`,
          }],
        });
        assertEquals(answer.stopReason, "end_turn");
        const asks = client.frames.slice(before).filter((frame) =>
          frame.method === "session/request_permission"
        );
        assert(
          asks.length >= 1,
          `expected at least one permission request; got ${
            JSON.stringify(
              client.frames.slice(before).map((frame) =>
                frame.method === "session/update"
                  ? (() => {
                    const update = (frame.params as Frame).update as Frame;
                    return [update.sessionUpdate, update.title, update.status];
                  })()
                  : frame.method ?? "response"
              ),
            )
          }`,
        );
        const statuses = client.updatesOf("tool_call_update", before).map((
          frame,
        ) => ((frame.params as Frame).update as Frame).status);
        assert(statuses.includes("completed"), JSON.stringify(statuses));
        await api.updateSession({ sessionID: sessionId, permissions: [] });
      });

      await t.step(
        "cancel answers the prompt as cancelled in time",
        async () => {
          client.onNextUpdate(() =>
            client.notify("session/cancel", { sessionId })
          );
          const answer = await client.request("session/prompt", {
            sessionId,
            prompt: [{
              type: "text",
              text: "Write the numbers from 1 to 300, one per line.",
            }],
          });
          assertEquals(answer.stopReason, "cancelled");
        },
      );

      await t.step("the session still works after a cancel", async () => {
        const answer = await client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "Reply with exactly the word DONE." }],
        });
        assertEquals(answer.stopReason, "end_turn");
      });

      await t.step(
        "a subagent's work is shown inside the call that started it",
        async () => {
          const before = client.frames.length;
          const answer = await client.request("session/prompt", {
            sessionId,
            prompt: [{
              type: "text",
              text:
                "Use your task tool to start one general subagent whose only job is to reply with the word PONG. Wait for its result before you answer, then tell me what it replied.",
            }],
          });
          assertEquals(answer.stopReason, "end_turn");
          const updates = client.frames.slice(before).flatMap((frame) =>
            frame.method === "session/update"
              ? [(frame.params as Frame).update as Frame]
              : []
          );
          const childOf = (update: Frame) =>
            (update._meta as Frame | undefined)?.["opencode/child-session"] as
              | Frame
              | undefined;
          const summary = JSON.stringify(
            updates.map((update) => [
              update.sessionUpdate,
              update.kind,
              update.status,
              update.title,
              childOf(update) ? "child" : "",
            ]),
          );
          const child = updates.filter((update) =>
            childOf(update) !== undefined
          );
          // Ora tells a subagent's call has returned by the child session id in its raw output.
          const returned = updates.filter((update) => {
            const metadata = (update.rawOutput as Frame | undefined)
              ?.metadata as Frame | undefined;
            // Ora settles the delegation only when its call names the child as completed.
            return update.sessionUpdate === "tool_call_update" &&
              update.status === "completed" &&
              childOf(update) === undefined &&
              typeof metadata?.sessionID === "string" &&
              metadata.status === "completed";
          });
          assert(returned.length > 0, `no returned subagent call: ${summary}`);
          // The subagent runs in the background. What it says while the parent's turn is still
          // running is shown inside that turn; what it says after the turn ended belongs to no
          // prompt and is not shown, so whether any child update appears depends on the model.
          for (const update of child) {
            assertEquals(childOf(update)!.parentID, sessionId);
          }
          console.log(`subagent: ${child.length} child updates projected`);
        },
      );

      await t.step(
        "MCP servers Ora attaches do not keep a session from opening",
        async () => {
          // Ora always attaches its workflow server over HTTP, and stdio servers of the user's own;
          // neither has to be reachable for the session to open.
          const extra = await client.request("session/new", {
            cwd: workspace,
            mcpServers: [
              {
                type: "http",
                name: "ora-workflow-completion",
                url: "http://127.0.0.1:9/mcp",
                headers: [{ name: "authorization", value: "Bearer test" }],
              },
              {
                name: "missing-stdio",
                command: join(home, "no-such-mcp-server"),
                args: [],
                env: [],
              },
            ],
          });
          assert((extra.sessionId as string).startsWith("ses_"));
          const answer = await client.request("session/prompt", {
            sessionId: extra.sessionId,
            prompt: [{
              type: "text",
              text: "Reply with exactly the word MCP.",
            }],
          });
          assertEquals(answer.stopReason, "end_turn");
          await client.request("session/delete", {
            sessionId: extra.sessionId,
          });
        },
      );

      await t.step("session/list names the session", async () => {
        const listed = await client.request("session/list", { cwd: workspace });
        const ids = (listed.sessions as Frame[]).map((item) => item.sessionId);
        assert(ids.includes(sessionId), JSON.stringify(ids));
      });

      await t.step(
        "session/load re-attaches without replaying history",
        async () => {
          const before = client.frames.length;
          const loaded = await client.request("session/load", {
            sessionId,
            cwd: workspace,
            mcpServers: [],
          });
          assert((loaded.configOptions as Frame[]).length > 0);
          assertEquals(client.updatesOf("agent_message_chunk", before), []);
          const answer = await client.request("session/prompt", {
            sessionId,
            prompt: [{
              type: "text",
              text: "Reply with exactly the word AGAIN.",
            }],
          });
          assertEquals(answer.stopReason, "end_turn");
        },
      );

      await t.step("an unknown session is reported as not found", async () => {
        const frame = await client.call("session/load", {
          sessionId: "ses_doesnotexist",
          cwd: workspace,
          mcpServers: [],
        });
        assertEquals((frame.error as Frame).message, "session not found");
      });

      await t.step(
        "close keeps a used session; delete removes it",
        async () => {
          await client.request("session/close", { sessionId });
          assertEquals((await api.getSession(sessionId)).id, sessionId);
          await client.request("session/delete", { sessionId });
          const listed = await client.request("session/list", {
            cwd: workspace,
          });
          const ids = (listed.sessions as Frame[]).map((item) =>
            item.sessionId
          );
          assertEquals(ids.includes(sessionId), false);
        },
      );
    } finally {
      await client.agent.stop();
      await server.stop();
      await Deno.remove(home, { recursive: true }).catch(() => {});
    }
  },
});
