// Adapted from OpenCode's `packages/cli/src/acp/sessions.ts` (MIT, see NOTICE.md in src/adapter).
import { resolve } from "@std/path";
import type {
  McpServerConfig,
  OpenCodeApi,
  SessionInfo,
} from "./opencode2/api.ts";
import type { Catalog, Catalogs } from "./catalog.ts";
import {
  availableCommands,
  type Change,
  configOptions,
  sameModel,
  type Selection,
} from "./config-option.ts";
import type { AcpConnection } from "./acp/connection.ts";
import type { HubEvent } from "./events.ts";
import { isObject, type JsonObject, RequestError } from "./acp/rpc.ts";
import { logger } from "../services/log.ts";

const log = logger("sessions");

/** A session this connection serves. */
export type Attached = {
  readonly id: string;
  readonly cwd: string;
  selection: Selection;
};

type Entry = {
  readonly attached: Attached;
  /** What the server last reported, which a switch to the same value leaves alone without an echo. */
  confirmed: Selection;
  /** This adapter's own switches whose echo has not arrived, oldest first. */
  readonly pending: Change[];
  /** The catalog the client last heard about, to tell what a reload changed. */
  announced: Catalog | undefined;
};

/** One MCP server of a `session/new` or `session/load`, as OpenCode registers it. */
export type McpServer = {
  readonly name: string;
  readonly config: McpServerConfig;
};

/**
 * The sessions this connection serves, and what keeps their selectors current.
 *
 * Model and mode changes the server reports — made by another client, or by the agent itself —
 * reach the client as `config_option_update`, while the echo of a change this adapter made is
 * recognised and swallowed. A catalog reload re-announces the selectors and the commands of every
 * session in that workspace.
 */
export class Sessions {
  readonly #api: OpenCodeApi;
  readonly #connection: AcpConnection;
  readonly #catalogs: Catalogs;
  readonly #entries = new Map<string, Entry>();
  /** MCP servers per session, kept across re-attaches so a reload does not add them again. */
  readonly #mcp = new Map<
    string,
    {
      servers: Map<string, McpServerConfig>;
      registered: Map<string, McpServerConfig>;
    }
  >();
  readonly #release: Array<() => void> = [];

  constructor(
    api: OpenCodeApi,
    connection: AcpConnection,
    catalogs: Catalogs,
    listen: (listener: (event: HubEvent) => void) => () => void,
  ) {
    this.#api = api;
    this.#connection = connection;
    this.#catalogs = catalogs;
    this.#release.push(listen((event) => this.#observe(event)));
    this.#release.push(
      catalogs.onChange((cwd, catalog) => this.#catalogChanged(cwd, catalog)),
    );
  }

  dispose(): void {
    for (const release of this.#release) release();
    this.#entries.clear();
  }

  /**
   * Serves a session on this connection: registers its MCP servers and answers its selectors.
   *
   * The returned `announce` sends the session's commands, and must run after the response that
   * names the session has been sent: a client cannot place an update for a session it does not
   * know yet.
   */
  async attach(
    session: SessionInfo,
    cwd: string,
    mcpServers: readonly McpServer[],
  ): Promise<
    {
      attached: Attached;
      configOptions: JsonObject[];
      announce: () => Promise<void>;
    }
  > {
    const catalog = await this.#catalogs.get(cwd);
    const selection: Selection = {
      model: session.model,
      modeID: session.agent,
    };
    const entry: Entry = {
      attached: { id: session.id, cwd, selection },
      confirmed: { ...selection },
      pending: [],
      announced: catalog,
    };
    this.#entries.set(session.id, entry);
    try {
      await this.#registerMcp(entry.attached, mcpServers);
    } catch (error) {
      if (this.#entries.get(session.id) === entry) {
        this.#entries.delete(session.id);
      }
      throw error;
    }
    return {
      attached: entry.attached,
      configOptions: configOptions(catalog, selection),
      announce: () =>
        this.#connection.sessionUpdate(session.id, {
          sessionUpdate: "available_commands_update",
          availableCommands: availableCommands(catalog),
        }),
    };
  }

  /** Stops serving a session; its MCP registrations are forgotten with it. */
  detach(sessionID: string): void {
    this.#entries.delete(sessionID);
    this.#mcp.delete(sessionID);
  }

  /** Releases a failed attach, unless a later attach of the same session replaced it. */
  release(attached: Attached): void {
    if (this.#entries.get(attached.id)?.attached === attached) {
      this.detach(attached.id);
    }
  }

  require(sessionID: string): Attached {
    const entry = this.#entries.get(sessionID);
    if (entry === undefined) throw RequestError.sessionNotFound(sessionID);
    return entry.attached;
  }

  /**
   * Switches a session's model or mode.
   *
   * The selection is updated first, so the server's echo of this switch finds nothing to change,
   * and restored if the switch fails.
   */
  async select(attached: Attached, change: Change): Promise<void> {
    const entry = this.#entries.get(attached.id);
    const own = entry?.attached === attached ? entry : undefined;
    // The server publishes nothing for a switch to its current value; only a real change is echoed.
    const tracked = own && !holds(own.confirmed, change)
      ? { ...change }
      : undefined;
    if (own && tracked) own.pending.push(tracked);
    const previous = attached.selection;
    attached.selection = { ...previous, ...change };
    try {
      if ("model" in change) {
        await this.#api.switchModel({
          sessionID: attached.id,
          model: change.model,
        });
      } else {
        await this.#api.switchAgent({
          sessionID: attached.id,
          agent: change.modeID,
        });
      }
    } catch (error) {
      if (own && tracked) {
        const index = own.pending.indexOf(tracked);
        if (index !== -1) own.pending.splice(index, 1);
      }
      const latest = own?.pending.findLast((item) => sameKind(item, change)) ??
        field(own?.confirmed ?? previous, change);
      attached.selection = { ...attached.selection, ...latest };
      throw error;
    }
  }

  /** Adds a session's MCP servers again after its location shut down, which drops them. */
  async restoreMcp(attached: Attached): Promise<void> {
    if (this.#mcp.has(attached.id)) await this.#registerMcp(attached, []);
  }

  async #registerMcp(
    attached: Attached,
    servers: readonly McpServer[],
  ): Promise<void> {
    const mcp = this.#mcp.get(attached.id) ??
      { servers: new Map(), registered: new Map() };
    this.#mcp.set(attached.id, mcp);
    for (const server of servers) mcp.servers.set(server.name, server.config);
    await Promise.all(
      [...mcp.servers].map(async ([name, config]) => {
        if (sameConfig(mcp.registered.get(name), config)) return;
        mcp.registered.set(name, config);
        try {
          await this.#api.addMcp({
            server: name,
            location: { directory: attached.cwd },
            config,
          });
        } catch (error) {
          mcp.registered.delete(name);
          throw error;
        }
      }),
    );
  }

  #observe(event: HubEvent): void {
    switch (event.type) {
      case "location.shutdown": {
        const directory = event.location?.directory;
        const target = directory === undefined ? undefined : resolve(directory);
        for (const [sessionID, entry] of this.#entries) {
          if (target === undefined || resolve(entry.attached.cwd) === target) {
            this.#mcp.get(sessionID)?.registered.clear();
          }
        }
        return;
      }
      case "session.renamed": {
        if (!this.#entries.has(event.data.sessionID)) return;
        void this.#connection.sessionUpdate(event.data.sessionID, {
          sessionUpdate: "session_info_update",
          title: event.data.title,
        }).catch(() => {});
        return;
      }
      case "session.model.selected":
      case "session.agent.selected": {
        const entry = this.#entries.get(event.data.sessionID);
        if (entry === undefined) return;
        const change: Change = event.type === "session.model.selected"
          ? { model: event.data.model }
          : { modeID: event.data.agent };
        this.#echoed(entry, change);
        return;
      }
    }
  }

  /**
   * Echoes arrive in switch order, so a matched echo also settles this adapter's earlier switches
   * of the same kind, and while one of them is still in flight it, not the echo, decides.
   */
  #echoed(entry: Entry, change: Change): void {
    entry.confirmed = { ...entry.confirmed, ...change };
    const index = entry.pending.findIndex((item) =>
      sameKind(item, change) && holds(item, change)
    );
    const settled = entry.pending.filter((item, position) =>
      position <= index && sameKind(item, change)
    );
    for (const item of settled) {
      entry.pending.splice(entry.pending.indexOf(item), 1);
    }
    if (index !== -1 || entry.pending.some((item) => sameKind(item, change))) {
      return;
    }
    const catalog = entry.announced;
    if (catalog === undefined) return;
    const before = configOptions(catalog, entry.attached.selection);
    entry.attached.selection = { ...entry.attached.selection, ...change };
    const after = configOptions(catalog, entry.attached.selection);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      void this.#connection.sessionUpdate(entry.attached.id, {
        sessionUpdate: "config_option_update",
        configOptions: after,
      }).catch(() => {});
    }
  }

  #catalogChanged(cwd: string, catalog: Catalog): void {
    const target = resolve(cwd);
    for (const entry of this.#entries.values()) {
      if (resolve(entry.attached.cwd) !== target) continue;
      const previous = entry.announced;
      entry.announced = catalog;
      const sessionId = entry.attached.id;
      const options = configOptions(catalog, entry.attached.selection);
      if (
        previous === undefined ||
        JSON.stringify(options) !==
          JSON.stringify(configOptions(previous, entry.attached.selection))
      ) {
        void this.#connection.sessionUpdate(sessionId, {
          sessionUpdate: "config_option_update",
          configOptions: options,
        }).catch(() => {});
      }
      if (
        previous === undefined ||
        JSON.stringify(availableCommands(catalog)) !==
          JSON.stringify(availableCommands(previous))
      ) {
        void this.#connection.sessionUpdate(sessionId, {
          sessionUpdate: "available_commands_update",
          availableCommands: availableCommands(catalog),
        }).catch((error) => log.debug("command update not sent", { error }));
      }
    }
  }
}

/** Reads `session/new`'s `mcpServers` into OpenCode's configuration; SSE is refused. */
export function parseMcpServers(value: unknown): McpServer[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw RequestError.invalidParams("mcpServers must be an array", {
      field: "mcpServers",
    });
  }
  return value.map((server): McpServer => {
    if (!isObject(server) || typeof server.name !== "string") {
      throw RequestError.invalidParams("every MCP server needs a name", {
        field: "mcpServers",
      });
    }
    const pairs = (list: unknown, key: "name") =>
      Object.fromEntries(
        (Array.isArray(list) ? list : []).filter(isObject).flatMap((pair) =>
          typeof pair[key] === "string" && typeof pair.value === "string"
            ? [[pair[key] as string, pair.value as string]]
            : []
        ),
      );
    if (server.type === "http") {
      if (typeof server.url !== "string") {
        throw RequestError.invalidParams(
          `MCP server ${server.name} has no url`,
          {
            field: "mcpServers",
          },
        );
      }
      return {
        name: server.name,
        config: {
          type: "remote",
          url: server.url,
          headers: pairs(server.headers, "name"),
          oauth: false,
        },
      };
    }
    if (server.type !== undefined && server.type !== "stdio") {
      throw RequestError.invalidParams(
        "Only stdio and HTTP MCP servers are supported",
        { field: "mcpServers" },
      );
    }
    if (typeof server.command !== "string") {
      throw RequestError.invalidParams(
        `MCP server ${server.name} has no command`,
        { field: "mcpServers" },
      );
    }
    return {
      name: server.name,
      config: {
        type: "local",
        command: [
          server.command,
          ...(Array.isArray(server.args)
            ? server.args.filter((arg): arg is string =>
              typeof arg === "string"
            )
            : []),
        ],
        environment: pairs(server.env, "name"),
      },
    };
  });
}

function sameKind(a: Change, b: Change): boolean {
  return ("model" in a) === ("model" in b);
}

function holds(selection: Selection, change: Change): boolean {
  return "model" in change
    ? sameModel(selection.model, change.model)
    : selection.modeID === change.modeID;
}

/** The value `selection` has for the setting `change` switches. */
function field(selection: Selection, change: Change): Selection {
  return "model" in change
    ? { model: selection.model }
    : { modeID: selection.modeID };
}

function sameConfig(
  a: McpServerConfig | undefined,
  b: McpServerConfig,
): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}
