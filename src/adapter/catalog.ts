// Adapted from OpenCode's `packages/cli/src/acp/catalog.ts` (MIT, see NOTICE.md in src/adapter).
import { resolve } from "@std/path";
import type {
  ModelInfo,
  ModelRef,
  OpenCodeApi,
  OpenCodeEvent,
} from "./opencode2/api.ts";
import { logger } from "../services/log.ts";

const log = logger("catalog");

/** Commands the adapter serves itself rather than through OpenCode's command list. */
export const BUILTIN_COMMANDS = new Map([
  ["compact", {
    description: "Compact the session",
    start: "compaction" as const,
  }],
]);

/** Everything a workspace offers a session: models, primary agents, commands and Skills. */
export type Catalog = {
  readonly models: ReadonlyArray<ModelInfo>;
  readonly defaultModel: ModelRef;
  readonly modes: ReadonlyArray<
    { id: string; name: string; description?: string }
  >;
  readonly defaultModeID: string;
  readonly commands: ReadonlyArray<{ name: string; description?: string }>;
  /** Skills whose id no command or built-in command already claims. */
  readonly skills: ReadonlyArray<{ id: string; description?: string }>;
  readonly providerNames: ReadonlyMap<string, string>;
};

/** The catalog cannot answer yet: OpenCode reports no model, or no primary agent. */
export class CatalogNotReadyError extends Error {
  constructor(readonly reason: "models" | "agents") {
    super(
      reason === "models"
        ? "No models are available"
        : "No primary agents are available",
    );
  }
}

export function findModel(
  models: ReadonlyArray<ModelInfo>,
  ref: Pick<ModelRef, "providerID" | "id">,
): ModelInfo | undefined {
  return models.find((model) =>
    model.providerID === ref.providerID && model.id === ref.id
  );
}

/** Narrows what a workspace offers; a platform route keeps exactly its frozen model. */
export type ModelFilter = (model: ModelInfo) => boolean;

type Listener = (cwd: string, catalog: Catalog) => void;

/** How often a cold location is polled while its plugins and providers come up. */
const POLL_MS = 25;
/** How long a cold location is given before its catalog is read anyway. */
const POLL_LIMIT_MS = 5_000;

/** Events after which a workspace's catalog is read again. */
const RELOAD_ON = new Set<string>([
  "model.updated",
  "agent.updated",
  "command.updated",
  "skill.updated",
  "provider.updated",
]);

/**
 * Per-workspace catalogs, read once and kept current from OpenCode's events.
 *
 * A session's model and mode selectors and its slash commands are all derived from the catalog,
 * so a provider the user logs into while a session is open shows up without a new session.
 */
export class Catalogs {
  readonly #api: OpenCodeApi;
  readonly #filter: ModelFilter;
  readonly #entries = new Map<string, Promise<Catalog>>();
  readonly #listeners = new Set<Listener>();

  constructor(api: OpenCodeApi, filter: ModelFilter = () => true) {
    this.#api = api;
    this.#filter = filter;
  }

  /** The workspace's catalog, read on first use; a failed read is retried on the next call. */
  get(cwd: string): Promise<Catalog> {
    const key = resolve(cwd);
    const cached = this.#entries.get(key);
    if (cached !== undefined) return cached;
    const loading = this.#load(cwd);
    this.#entries.set(key, loading);
    loading.catch(() => {
      if (this.#entries.get(key) === loading) this.#entries.delete(key);
    });
    return loading;
  }

  /** Reads the workspace's catalog again and tells every listener when it is in. */
  async reload(cwd: string): Promise<Catalog> {
    const key = resolve(cwd);
    const loading = this.#read(cwd);
    const previous = this.#entries.get(key);
    this.#entries.set(key, loading);
    try {
      const catalog = await loading;
      for (const listener of this.#listeners) listener(cwd, catalog);
      return catalog;
    } catch (error) {
      // A failed reload keeps the last good answer rather than leaving the workspace with none.
      if (this.#entries.get(key) === loading) {
        if (previous === undefined) this.#entries.delete(key);
        else this.#entries.set(key, previous);
      }
      throw error;
    }
  }

  /** Calls `listener` with every catalog a reload produces; returns the unsubscribe. */
  onChange(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Reloads the catalogs an event says changed: its location's, or every one it may affect. */
  observe(event: OpenCodeEvent): void {
    if (!RELOAD_ON.has(event.type)) return;
    const directory = event.location?.directory;
    const targets = directory === undefined
      ? [...this.#entries.keys()]
      : [resolve(directory)].filter((key) => this.#entries.has(key));
    for (const target of targets) {
      this.reload(target).catch((error) =>
        log.warn("catalog reload failed", { context: { cwd: target }, error })
      );
    }
  }

  async #load(cwd: string): Promise<Catalog> {
    const at = { location: { directory: cwd } };
    // A cold location lists no plugins until activation finishes, and providers may still be
    // discovering models after that, so both are waited for, briefly.
    const deadline = Date.now() + POLL_LIMIT_MS;
    while (Date.now() < deadline) {
      try {
        if (await this.#api.pluginCount(at) > 0) break;
      } catch {
        break;
      }
      await delay(POLL_MS);
    }
    while (true) {
      try {
        return await this.#read(cwd);
      } catch (error) {
        if (
          !(error instanceof CatalogNotReadyError) || Date.now() >= deadline
        ) {
          throw error;
        }
      }
      await delay(POLL_MS);
    }
  }

  async #read(cwd: string): Promise<Catalog> {
    const at = { location: { directory: cwd } };
    const [models, preferred, agents, commands, skills, providers] =
      await Promise.all([
        this.#api.listModels(at),
        this.#api.defaultModel(at),
        this.#api.listAgents(at),
        this.#api.listCommands(at),
        this.#api.listSkills(at),
        this.#api.listProviders(at),
      ]);
    const enabled = models.data.filter((model) =>
      model.enabled && this.#filter(model)
    );
    // The default is read in parallel with the list, so it can name a model the list lacks.
    const defaultModel =
      (preferred.data && findModel(enabled, preferred.data)) ??
        enabled[0];
    if (defaultModel === undefined) throw new CatalogNotReadyError("models");
    const primary = agents.data.filter((agent) =>
      agent.mode !== "subagent" && !agent.hidden
    );
    // OpenCode lists its resolved default agent first: the one a new session runs.
    const defaultAgent = primary[0];
    if (defaultAgent === undefined) throw new CatalogNotReadyError("agents");
    const ownCommands = commands.data.filter((command) =>
      !BUILTIN_COMMANDS.has(command.name)
    );
    const commandNames = new Set(ownCommands.map((command) => command.name));
    return {
      models: enabled,
      defaultModel: {
        providerID: defaultModel.providerID,
        id: defaultModel.id,
        variant: defaultModel.variants.find((variant) =>
          variant.id === "default"
        )?.id,
      },
      modes: primary.map((agent) => ({
        id: agent.id,
        name: agent.name,
        description: agent.description,
      })),
      defaultModeID: defaultAgent.id,
      commands: ownCommands,
      skills: skills.data
        .filter((skill) =>
          !BUILTIN_COMMANDS.has(skill.id) && !commandNames.has(skill.id)
        )
        .map((skill) => ({ id: skill.id, description: skill.description })),
      providerNames: new Map(
        providers.data.map((provider) => [provider.id, provider.name]),
      ),
    };
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}
