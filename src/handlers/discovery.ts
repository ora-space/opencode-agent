import type {
  AgentCommand,
  AgentDiscovery,
  AgentDiscoveryContext,
  AgentModel,
  HostProcesses,
} from "@ora-space/plugin-sdk";
import {
  AGENT_DISCOVERY_CLEANUP_RESERVE_MS,
  AGENT_METHODS,
  INVALID_PARAMS,
  PluginMethodError,
} from "@ora-space/plugin-sdk";
import { type Catalog, Catalogs } from "../adapter/catalog.ts";
import { availableCommands, configOptions } from "../adapter/config-option.ts";
import { type OpenCodeApi, openCodeApi } from "../adapter/opencode2/api.ts";
import {
  type RunningServer,
  startServer,
} from "../adapter/opencode2/server-host.ts";
import { spawnOpenCode } from "../services/command.ts";
import type { FrozenModel } from "../services/model-guard.ts";
import { hostChild } from "../services/opencode-client.ts";
import { logger } from "../services/log.ts";

const log = logger("discovery");

/**
 * How long one discovery's answer is reused before OpenCode is asked again.
 *
 * Ora deliberately keeps no copy: discovery is on demand, so a picker that re-renders asks again,
 * and without a running agent every ask costs a server start. A short window collapses that burst
 * without outliving the reason a catalog changes — logging into a provider, or editing OpenCode's
 * config — which stays visible the next time the picker is opened.
 */
const CATALOG_TTL_MS = 5 * 60_000;

/** The longest a one-shot server is given to start and answer, whatever Ora's deadline allows. */
const ONE_SHOT_BUDGET_MS = 60_000;

/** Reads a workspace's catalog: from the running agent's server, or from one started for it. */
export type CatalogSource = (cwd: string, deadline: number) => Promise<Catalog>;

/** One discovery's in-flight or recent answer. */
interface CachedDiscovery {
  discovery: Promise<AgentDiscovery>;
  cwd: string;
  expiresAt: number;
}

/** Answers by workspace and by whether commands were asked for, in this process's memory only. */
const discoveries = new Map<string, CachedDiscovery>();

/** Drops the answers for one workspace so the next request reads the current catalog. */
export function invalidateOpenCodeDiscovery(cwd: string): void {
  for (const [key, cached] of discoveries) {
    if (cached.cwd === cwd) discoveries.delete(key);
  }
}

/** Drops every answer when this plugin generation is going away. */
export function invalidateAllOpenCodeDiscovery(): void {
  discoveries.clear();
}

/**
 * Serves `agent/discover` (and, through the SDK, `agent/list_models`) from OpenCode's catalog.
 *
 * The models and commands are the same ones a session's selectors and its
 * `available_commands_update` are built from (`config-option.ts`), so the ids a user picks before
 * a session exists are the values the session's model selector accepts. No session is created.
 *
 * While the agent runs, its server and its live catalogs answer, and nothing is cached: they
 * follow OpenCode's own change events. Otherwise a one-shot server is started for the answer,
 * which is cached briefly; a concurrent second call joins the one in flight.
 */
export function discoverOpenCode(
  source: CatalogSource,
  context: AgentDiscoveryContext,
  live: boolean,
): Promise<AgentDiscovery> {
  const { cwd, includeCommands } = context;
  if (typeof cwd !== "string" || cwd.trim() === "") {
    log.warn("agent/discover refused: no workspace cwd");
    throw new PluginMethodError(
      INVALID_PARAMS,
      "agent/discover requires the cwd of the workspace to discover for",
    );
  }
  // The answer must leave the cleanup reserve before Ora's deadline untouched.
  const deadline = context.deadline - AGENT_DISCOVERY_CLEANUP_RESERVE_MS;
  if (live) return read(source, cwd, includeCommands, deadline);
  const key = JSON.stringify([cwd, includeCommands === true]);
  const cached = discoveries.get(key);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    log.debug("discovery served from cache", { context: { cwd } });
    return cached.discovery;
  }
  const startedAt = Date.now();
  const discovery = read(source, cwd, includeCommands, deadline);
  discoveries.set(key, {
    discovery,
    cwd,
    expiresAt: Date.now() + CATALOG_TTL_MS,
  });
  // A failure is not an answer worth reusing: a provider the user is in the middle of configuring
  // must not keep the picker broken for the whole window.
  void discovery.then(
    (discovered) =>
      log.info("discovery completed", {
        context: {
          cwd,
          durationMs: Date.now() - startedAt,
          models: discovered.models.length,
          commands: discovered.commands?.length,
        },
      }),
    (error) => {
      log.warn("discovery failed; answer not cached", {
        context: { cwd, durationMs: Date.now() - startedAt },
        error,
      });
      if (discoveries.get(key)?.discovery === discovery) {
        discoveries.delete(key);
      }
    },
  );
  return discovery;
}

/**
 * Serves `agent/discover` for the route this connection runs on.
 *
 * A platform route offers exactly its frozen model, and no commands: starting a server would read
 * the host's own configuration and credentials — a run nobody admitted — and list what that finds.
 * Otherwise discovery is answered for the Workspace the host named, not for the connection's own
 * directory: a user can open pickers for a project this connection never ran in.
 */
export function discoverForRoute(
  frozen: FrozenModel | undefined,
  running: Catalogs | undefined,
  processes: HostProcesses | undefined,
  context: AgentDiscoveryContext,
): Promise<AgentDiscovery> {
  if (frozen !== undefined) {
    return Promise.resolve({
      models: [{ id: frozen.id, displayName: frozen.name, default: true }],
    });
  }
  if (running !== undefined) {
    return discoverOpenCode((cwd) => running.get(cwd), context, true);
  }
  if (processes === undefined) {
    throw new Error(`${AGENT_METHODS.discover} was called before activation`);
  }
  return discoverOpenCode(oneShotSource(processes), context, false);
}

/** Starts a server for one answer and stops it again, whatever the answer was. */
export function oneShotSource(
  processes: HostProcesses,
  makeApi: (server: RunningServer["server"]) => OpenCodeApi = openCodeApi,
): CatalogSource {
  return async (cwd, deadline) => {
    const budget = Math.max(
      1_000,
      Math.min(ONE_SHOT_BUDGET_MS, deadline - Date.now()),
    );
    // Resolution failures — no CLI on PATH, a bundled one that cannot run — surface as the
    // classified errors Ora acts on.
    const server = await startServer(
      async (args, env) =>
        hostChild(await spawnOpenCode(processes, { args, cwd, env })),
      budget,
    );
    try {
      return await withDeadline(
        new Catalogs(makeApi(server.server)).get(cwd),
        deadline,
      );
    } finally {
      await server.stop().catch((error) =>
        log.debug("one-shot server did not stop cleanly", { error })
      );
    }
  };
}

async function read(
  source: CatalogSource,
  cwd: string,
  includeCommands: boolean | undefined,
  deadline: number,
): Promise<AgentDiscovery> {
  const catalog = await source(cwd, deadline);
  const models = modelsOf(catalog);
  return includeCommands
    ? { models, commands: commandsOf(catalog) }
    : { models };
}

/** The model selector a new session would show, flattened into Ora's list. */
export function modelsOf(catalog: Catalog): AgentModel[] {
  const selector = configOptions(catalog, {}).find((option) =>
    option.category === "model"
  );
  if (selector === undefined || !Array.isArray(selector.options)) return [];
  return selector.options.flatMap((option): AgentModel[] => {
    if (
      typeof option !== "object" || option === null || Array.isArray(option)
    ) {
      return [];
    }
    const value = option.value;
    const name = option.name;
    if (typeof value !== "string") return [];
    return [{
      id: value,
      displayName: typeof name === "string" ? name : value,
      default: value === selector.currentValue,
    }];
  });
}

/** The slash commands a new session would report, in the same order. */
export function commandsOf(catalog: Catalog): AgentCommand[] {
  return availableCommands(catalog).map((command) => ({
    name: String(command.name),
    description: String(command.description ?? ""),
  }));
}

function withDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  let timer: number | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("OpenCode did not report its catalog in time")),
      Math.max(0, remaining),
    );
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
