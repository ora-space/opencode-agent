import type { HostProcesses, JsonValue } from "@ora-space/plugin-sdk";
import { spawnBundledOpenCode, spawnOpenCode } from "./command.ts";
import { logger } from "./log.ts";
import { type FrozenModel, ModelGuard } from "./model-guard.ts";
import type { ModelRoute } from "./model-route.ts";
import { OpenCodeAcpAgent } from "../adapter/agent.ts";
import type { Catalogs } from "../adapter/catalog.ts";
import { type OpenCodeApi, openCodeApi } from "../adapter/opencode2/api.ts";
import {
  type RunningServer,
  startServer,
} from "../adapter/opencode2/server-host.ts";

const log = logger("opencode-client");

/** How long `opencode serve` is given to print its address; a cold start installs plugins first. */
const SERVER_READY_TIMEOUT_MS = 60_000;

/** The subset of a spawned child process this client depends on, so tests can substitute one. */
export interface SpawnedProcess {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  readonly pid: number | undefined;
  kill(): void;
  readonly exited: Promise<void>;
}

/** Spawns the CLI with `args` in `cwd`, adding `env` to the host-provided environment. */
export type SpawnCli = (
  args: string[],
  cwd: string,
  env: Record<string, string>,
) => SpawnedProcess | Promise<SpawnedProcess>;

export interface OpenCodeClientOptions {
  /**
   * Overrides process spawning; injected by tests. Production spawns through `attachProcesses`.
   *
   * Which program a spawn resolves to is `command.ts`'s decision and is deliberately not a
   * parameter here: this class owns the CLI's lifetime, not the question of where it lives.
   */
  spawn?: SpawnCli;
  /** Overrides the HTTP client built for the started server; injected by tests. */
  api?: (server: RunningServer["server"]) => OpenCodeApi;
  /** Receives every ACP frame this agent sends to Ora, in order. */
  onAcpFrame?: (frame: JsonValue) => void;
  /** Invoked after the server exits on its own, never after an explicit stop. */
  onExited?: () => void;
}

interface Running {
  readonly server: RunningServer;
  readonly api: OpenCodeApi;
  readonly agent: OpenCodeAcpAgent;
}

/**
 * Owns one `opencode serve` and the ACP agent that drives it through OpenCode's SDK.
 *
 * The plugin owns the server's whole lifetime: start on `agent/start`, stop on `agent/stop`. Ora
 * talks ACP to this plugin, and this plugin talks HTTP to the server; nothing the server prints
 * is part of the protocol. With a platform route, {@link ModelGuard} reads every frame in both
 * directions, so a client cannot leave the frozen provider or model and no secret reaches Ora.
 */
export class OpenCodeClient {
  readonly #spawn: SpawnCli;
  readonly #makeApi: (server: RunningServer["server"]) => OpenCodeApi;
  readonly #onAcpFrame: (frame: JsonValue) => void;
  readonly #onExited: () => void;
  /** Supplied by `attachProcesses` once the plugin's `Plugin` instance exists; see `main.ts`. */
  #processes: HostProcesses | undefined;
  #running: Running | undefined;
  /** The platform route every generation of the server starts with; absent on a local host. */
  #route: ModelRoute | undefined;
  /** Holds every ACP frame of a platform-model execution to its route and model. */
  #guard: ModelGuard | undefined;

  constructor(options: OpenCodeClientOptions = {}) {
    this.#spawn = options.spawn ??
      ((args, cwd, env) => this.#spawnViaHost(args, cwd, env));
    this.#makeApi = options.api ?? openCodeApi;
    this.#onAcpFrame = options.onAcpFrame ?? (() => {});
    this.#onExited = options.onExited ?? (() => {});
  }

  /** The only model a platform route may use; `undefined` keeps OpenCode's own discovery. */
  get frozenModel(): FrozenModel | undefined {
    return this.#guard?.model;
  }

  get running(): boolean {
    return this.#running !== undefined;
  }

  /** The running server's catalogs, which discovery reads instead of starting a server of its own. */
  get catalogs(): Catalogs | undefined {
    return this.#running?.agent.catalogs;
  }

  /** Supplies the host-managed process client this plugin spawns the CLI through. */
  attachProcesses(processes: HostProcesses): void {
    this.#processes = processes;
  }

  /**
   * Fixes the platform route for every later start, including a restart.
   *
   * One plugin process serves one execution, so the route is set once per `agent/start`;
   * `undefined` returns to OpenCode's own configuration.
   */
  useRoute(route: ModelRoute | undefined): void {
    this.#route = route;
    this.#guard = route === undefined
      ? undefined
      : new ModelGuard(route.model, route.secrets);
  }

  /**
   * Starts `opencode serve` in `cwd` and connects the ACP agent to it.
   *
   * Any previous server is stopped first, so a restart cannot leave two agents answering the same
   * host connection.
   */
  async start(cwd: string): Promise<void> {
    const restarting = this.#running !== undefined;
    await this.stop();
    log.info(restarting ? "restarting the server" : "starting the server", {
      context: { cwd },
    });
    const route = this.#route;
    const guard = this.#guard;
    const scrub = (line: string) => guard?.scrub(line) ?? line;
    let server: RunningServer;
    try {
      server = await startServer(
        (args, env) =>
          this.#spawn(args, cwd, { ...route?.environment, ...env }),
        SERVER_READY_TIMEOUT_MS,
        scrub,
      );
    } catch (error) {
      log.warn("the server could not be started", { context: { cwd }, error });
      throw error;
    }
    const api = this.#makeApi(server.server);
    let agent: OpenCodeAcpAgent;
    try {
      const version = await api.version();
      agent = new OpenCodeAcpAgent(
        api,
        (frame) => Promise.resolve(this.#emit(frame, guard)),
        { version },
      );
      await agent.start();
    } catch (error) {
      log.warn("the server started but could not be reached", { error });
      await server.stop().catch(() => {});
      throw error;
    }
    const running: Running = { server, api, agent };
    this.#running = running;
    void server.exited.then(() => {
      // A superseded generation's exit is old news; only the live server going away matters.
      if (this.#running !== running) return;
      this.#running = undefined;
      log.warn("opencode serve exited unexpectedly");
      void agent.stop();
      this.#onExited();
    });
    log.info("server running", {
      context: { cwd, platformRoute: route !== undefined },
    });
  }

  /**
   * Accepts one host ACP frame for the agent.
   *
   * On a platform route every frame passes the {@link ModelGuard} first: a request that would
   * replace the provider or the model is answered here and never reaches the agent.
   */
  writeAcp(frame: JsonValue): void {
    const decision = this.#guard?.inbound(frame) ?? { forward: frame };
    if ("reply" in decision) {
      log.info(
        "answered a host ACP request the platform route does not allow",
        {
          context: summarize(frame),
        },
      );
      this.#onAcpFrame(decision.reply);
      return;
    }
    if ("drop" in decision) {
      log.info(
        "dropped a host ACP notification the platform route does not allow",
        { context: summarize(frame) },
      );
      return;
    }
    const running = this.#running;
    if (running === undefined) {
      throw new Error("the OpenCode agent is not running");
    }
    running.agent.receive(decision.forward);
  }

  /** Stops the agent and the server; idempotent when already stopped. */
  async stop(): Promise<void> {
    const running = this.#running;
    this.#running = undefined;
    if (running === undefined) {
      log.debug("stop requested with no server running");
      return;
    }
    log.info("stopping the server");
    await running.agent.stop().catch((error) =>
      log.warn("the agent did not stop cleanly", { error })
    );
    await running.server.stop().catch((error) =>
      log.warn("the server did not stop cleanly", { error })
    );
  }

  /** Sends one agent frame to Ora, scrubbed and narrowed to the frozen model on a platform route. */
  #emit(frame: JsonValue, guard: ModelGuard | undefined): void {
    if (guard === undefined) {
      this.#onAcpFrame(frame);
      return;
    }
    const scrubbed = JSON.parse(
      guard.scrub(JSON.stringify(frame)),
    ) as JsonValue;
    this.#onAcpFrame(guard.outbound(scrubbed));
  }

  /**
   * Asks the host to spawn and own the CLI process, adapting its `HostChildProcess` handle onto
   * `SpawnedProcess` so nothing else here knows who owns the OS process.
   */
  async #spawnViaHost(
    args: string[],
    cwd: string,
    env: Record<string, string>,
  ): Promise<SpawnedProcess> {
    if (this.#processes === undefined) {
      throw new Error(
        "OpenCodeClient cannot spawn before attachProcesses() runs",
      );
    }
    // A platform route runs only the CLI this package ships; see `spawnBundledOpenCode`.
    const child = this.#route === undefined
      ? await spawnOpenCode(this.#processes, { args, cwd, env })
      : await spawnBundledOpenCode(this.#processes, { args, cwd, env });
    return hostChild(child);
  }
}

/** Adapts a host-owned child onto {@link SpawnedProcess}. */
export function hostChild(
  child: Awaited<ReturnType<typeof spawnOpenCode>>,
): SpawnedProcess {
  return {
    stdin: new WritableStream<Uint8Array>({
      write: (chunk) => child.write(chunk),
      close: () => child.closeStdin(),
    }),
    stdout: child.stdout,
    stderr: child.stderr,
    pid: child.pid,
    // Best effort: the host already treats kill() as idempotent and tolerant of a process
    // that is already gone, so a rejection here is nothing callers need to observe.
    kill: () => void child.kill().catch(() => {}),
    exited: child.exited.then(() => undefined),
  };
}

/** The envelope fields of one frame that are safe to log: never its params or result. */
function summarize(frame: JsonValue): Record<string, unknown> {
  if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
    return {};
  }
  return {
    method: typeof frame.method === "string" ? frame.method : undefined,
    id: typeof frame.id === "string" || typeof frame.id === "number"
      ? frame.id
      : undefined,
  };
}
