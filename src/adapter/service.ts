// Adapted from OpenCode's `packages/cli/src/acp/service.ts` (MIT, see NOTICE.md in src/adapter).
import type { OpenCodeApi, SessionInfo } from "./opencode2/api.ts";
import type { Catalogs } from "./catalog.ts";
import { configOptions, resolveChange } from "./config-option.ts";
import { CHILD_META_KEY } from "./acp/child.ts";
import { type JsonObject, RequestError, stringField } from "./acp/rpc.ts";
import {
  activate,
  grant,
  listDirectories,
  parseCwd,
  parseDirectories,
} from "./directories.ts";
import { parseMcpServers, type Sessions } from "./sessions.ts";
import type { Turns } from "./turn.ts";
import { classify } from "./errors.ts";
import { logger } from "../services/log.ts";

const log = logger("acp-service");

/** What a request handler answers, and what has to follow once that answer is on its way. */
export type Handled = {
  readonly result: JsonObject;
  /** Runs after the response is queued: updates for a session the client has just learned of. */
  readonly after?: () => Promise<void>;
};

export interface ServiceDependencies {
  readonly api: OpenCodeApi;
  readonly catalogs: Catalogs;
  readonly sessions: Sessions;
  readonly turns: Turns;
  /** The version `initialize` reports for the agent. */
  readonly version: string;
}

/**
 * The ACP methods this adapter serves, each answered from OpenCode's API.
 *
 * Loading a session does not replay its history: Ora reads past turns from OpenCode's own store
 * and drops replayed frames, and a long replay would only crowd its per-session queue.
 */
export class AcpService {
  readonly #deps: ServiceDependencies;
  /** Sessions opened but never prompted; closing one removes it rather than keeping it empty. */
  readonly #unprompted = new Set<string>();

  constructor(deps: ServiceDependencies) {
    this.#deps = deps;
  }

  /** Serves one request; rejects with the {@link RequestError} the client should receive. */
  async handle(method: string, params: JsonObject): Promise<Handled> {
    try {
      return await this.#dispatch(method, params);
    } catch (error) {
      throw classify(error);
    }
  }

  /** Serves one notification; the only one ACP v1 defines for an agent is `session/cancel`. */
  notify(method: string, params: JsonObject): void {
    if (method === "session/cancel") {
      const sessionId = stringField(params, "sessionId");
      if (sessionId !== undefined) this.#deps.turns.cancel(sessionId);
      return;
    }
    log.debug("ignored an ACP notification", { context: { method } });
  }

  #dispatch(method: string, params: JsonObject): Promise<Handled> {
    switch (method) {
      case "initialize":
        return Promise.resolve({ result: this.#initialize() });
      case "authenticate":
        return Promise.resolve({ result: {} });
      case "session/new":
        return this.#newSession(params);
      case "session/load":
        return this.#loadSession(params, "load");
      case "session/resume":
        return this.#loadSession(params, "resume");
      case "session/fork":
        return this.#forkSession(params);
      case "session/list":
        return this.#listSessions(params).then((result) => ({ result }));
      case "session/close":
        return this.#closeSession(params).then((result) => ({ result }));
      case "session/delete":
        return this.#deleteSession(params).then((result) => ({ result }));
      case "session/set_config_option":
        return this.#setConfigOption(params).then((result) => ({ result }));
      case "session/set_mode":
        return this.#setMode(params).then((result) => ({ result }));
      case "session/prompt": {
        const sessionId = stringField(params, "sessionId") ?? "";
        this.#unprompted.delete(sessionId);
        return this.#deps.turns.prompt(params).then((result) => ({ result }));
      }
      default:
        return Promise.reject(RequestError.methodNotFound(method));
    }
  }

  #initialize(): JsonObject {
    return {
      protocolVersion: 1,
      agentCapabilities: {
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
      },
      authMethods: [{
        id: "opencode-login",
        name: "Login with opencode",
        description: "Run `opencode auth login` in the terminal",
      }],
      agentInfo: { name: "OpenCode", version: this.#deps.version },
    };
  }

  async #newSession(params: JsonObject): Promise<Handled> {
    const { api, catalogs, sessions } = this.#deps;
    const cwd = parseCwd(params.cwd);
    const directories = parseDirectories(cwd, params.additionalDirectories);
    const mcpServers = parseMcpServers(params.mcpServers);
    // Read first, so a catalog that cannot load leaves no session behind.
    await catalogs.get(cwd);
    const created = await api.createSession({
      location: { directory: cwd },
      ...grant(directories),
    });
    const attachment = await sessions.attach(created, cwd, mcpServers);
    this.#unprompted.add(created.id);
    return {
      result: {
        sessionId: created.id,
        configOptions: attachment.configOptions,
      },
      after: attachment.announce,
    };
  }

  async #loadSession(
    params: JsonObject,
    kind: "load" | "resume",
  ): Promise<Handled> {
    const { api, sessions } = this.#deps;
    const cwd = parseCwd(params.cwd);
    const directories = parseDirectories(cwd, params.additionalDirectories);
    const mcpServers = parseMcpServers(params.mcpServers);
    const session = await this.#getSession(params.sessionId);
    await activate(api, session, directories);
    const attachment = await sessions.attach(
      session,
      session.location.directory,
      mcpServers,
    );
    return {
      result: { configOptions: attachment.configOptions },
      // A resume restores the session silently; a load announces its commands as a new one does.
      after: kind === "load" ? attachment.announce : undefined,
    };
  }

  async #forkSession(params: JsonObject): Promise<Handled> {
    const { api, sessions } = this.#deps;
    const cwd = parseCwd(params.cwd);
    const directories = parseDirectories(cwd, params.additionalDirectories);
    const mcpServers = parseMcpServers(params.mcpServers);
    const session = await this.#getSession(params.sessionId);
    const forked = await api.forkSession({ sessionID: session.id });
    // A fork inherits its source's grants; this request's replace them.
    await activate(api, forked, directories);
    const attachment = await sessions.attach(
      forked,
      forked.location.directory,
      mcpServers,
    );
    return {
      result: {
        sessionId: forked.id,
        configOptions: attachment.configOptions,
      },
      after: attachment.announce,
    };
  }

  async #listSessions(params: JsonObject): Promise<JsonObject> {
    const cwd = params.cwd === undefined || params.cwd === null
      ? undefined
      : parseCwd(params.cwd);
    const cursor = stringField(params, "cursor");
    const page = await this.#deps.api.listSessions({
      ...(cwd !== undefined ? { directory: cwd } : {}),
      order: "desc",
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    const next = page.cursor.next;
    return {
      sessions: page.data.map((session) => {
        const additionalDirectories = listDirectories(session);
        return {
          sessionId: session.id,
          cwd: session.location.directory,
          ...(additionalDirectories.length > 0
            ? { additionalDirectories }
            : {}),
          title: session.title ??
            `${session.parentID ? "Child" : "New"} session - ${
              new Date(session.time.created).toISOString()
            }`,
          updatedAt: new Date(session.time.updated).toISOString(),
          ...(session.parentID
            ? {
              _meta: {
                [CHILD_META_KEY]: {
                  id: session.id,
                  parentID: session.parentID,
                  ...(session.title ? { title: session.title } : {}),
                },
              },
            }
            : {}),
        };
      }),
      ...(typeof next === "string" && next ? { nextCursor: next } : {}),
    };
  }

  async #closeSession(params: JsonObject): Promise<JsonObject> {
    const sessionId = stringField(params, "sessionId") ?? "";
    await this.#deps.turns.close(sessionId);
    this.#deps.sessions.detach(sessionId);
    if (this.#unprompted.delete(sessionId)) {
      try {
        // Another client of the same server may have used it meanwhile.
        const messages = await this.#deps.api.listMessages({
          sessionID: sessionId,
          limit: 1,
        });
        if (messages.data.length === 0) {
          await this.#deps.api.removeSession(sessionId);
        }
      } catch (error) {
        log.warn("could not remove an unused session", { error });
      }
    }
    return {};
  }

  async #deleteSession(params: JsonObject): Promise<JsonObject> {
    const sessionId = stringField(params, "sessionId") ?? "";
    this.#unprompted.delete(sessionId);
    await this.#deps.turns.close(sessionId);
    try {
      await this.#deps.api.removeSession(sessionId);
    } catch (error) {
      const tag = (error as { _tag?: unknown })?._tag;
      if (tag !== "SessionNotFoundError" && tag !== "InvalidRequestError") {
        throw error;
      }
    }
    this.#deps.sessions.detach(sessionId);
    return {};
  }

  async #setConfigOption(params: JsonObject): Promise<JsonObject> {
    const attached = this.#deps.sessions.require(
      stringField(params, "sessionId") ?? "",
    );
    const configId = stringField(params, "configId") ?? "";
    const value = params.value;
    if (typeof value !== "string") {
      throw RequestError.invalidParams(
        `config option value must be a string: ${configId}`,
        { configId },
      );
    }
    await this.#select(attached.cwd, attached, configId, value);
    return {
      configOptions: configOptions(
        await this.#deps.catalogs.get(attached.cwd),
        attached.selection,
      ),
    };
  }

  async #setMode(params: JsonObject): Promise<JsonObject> {
    const attached = this.#deps.sessions.require(
      stringField(params, "sessionId") ?? "",
    );
    await this.#select(
      attached.cwd,
      attached,
      "mode",
      stringField(params, "modeId") ?? "",
    );
    return {};
  }

  /** Applies a selector change; an unknown value is looked up once more in a freshly read catalog. */
  async #select(
    cwd: string,
    attached: ReturnType<Sessions["require"]>,
    configId: string,
    value: string,
  ): Promise<void> {
    const { catalogs, sessions } = this.#deps;
    let change;
    try {
      change = resolveChange(
        await catalogs.get(cwd),
        attached.selection,
        configId,
        value,
      );
    } catch (error) {
      if (!(error instanceof RequestError) || configId === "") throw error;
      change = resolveChange(
        await catalogs.reload(cwd),
        attached.selection,
        configId,
        value,
      );
    }
    await sessions.select(attached, change);
  }

  async #getSession(value: unknown): Promise<SessionInfo> {
    if (typeof value !== "string" || !value.startsWith("ses_")) {
      throw RequestError.sessionNotFound(String(value ?? ""));
    }
    return await this.#deps.api.getSession(value);
  }
}
