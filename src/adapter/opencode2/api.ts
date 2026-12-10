import {
  OpenCode,
  type OpenCodeEvent,
  type SessionInfo,
} from "@opencode/client";
import type {
  AgentListOutput,
  CommandListOutput,
  MessageListInput,
  ModelDefaultOutput,
  ModelListOutput,
  PermissionReplyInput,
  ProviderListOutput,
  SessionCommandInput,
  SessionCompactInput,
  SessionCreateInput,
  SessionForkInput,
  SessionFormCancelInput,
  SessionListInput,
  SessionMessagesResponse,
  SessionPromptInput,
  SessionsResponse,
  SessionSwitchAgentInput,
  SessionSwitchModelInput,
  SessionSyntheticInput,
  SessionUpdateInput,
  SkillListOutput,
} from "@opencode/client";

export type {
  ModelInfo,
  ModelRef,
  OpenCodeEvent,
  SessionInfo,
  SessionMessageInfo,
} from "@opencode/client";

/** Where a running `opencode serve` listens and the password it was started with. */
export interface OpenCodeServer {
  baseUrl: string;
  password: string;
}

/** One OpenCode permission rule; later rules win over earlier ones. */
export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/** Every location-scoped read the adapter makes names the directory it reads for. */
type At = { location: { directory: string } };

/** The local or remote MCP server configuration OpenCode registers for one location. */
export type McpServerConfig =
  | {
    type: "local";
    command: string[];
    environment: Record<string, string>;
  }
  | {
    type: "remote";
    url: string;
    headers: Record<string, string>;
    oauth: false;
  };

/**
 * The part of OpenCode's HTTP API the adapter drives.
 *
 * It is narrower than the published client on purpose: every call the ACP layer makes is listed
 * here, so a test can stand in for the server with a fake that answers exactly these, and a
 * review of this file shows the whole surface a CLI upgrade has to keep.
 */
export interface OpenCodeApi {
  /** The version of the running server, which `initialize` reports as the agent's. */
  version(): Promise<string>;
  createSession(input: SessionCreateInput): Promise<SessionInfo>;
  getSession(sessionID: string): Promise<SessionInfo>;
  listSessions(input: SessionListInput): Promise<SessionsResponse>;
  removeSession(sessionID: string): Promise<void>;
  forkSession(input: SessionForkInput): Promise<SessionInfo>;
  updateSession(input: SessionUpdateInput): Promise<void>;
  switchModel(input: SessionSwitchModelInput): Promise<void>;
  switchAgent(input: SessionSwitchAgentInput): Promise<void>;
  prompt(input: SessionPromptInput): Promise<{ id: string }>;
  command(input: SessionCommandInput): Promise<void>;
  synthetic(input: SessionSyntheticInput): Promise<void>;
  compact(input: SessionCompactInput): Promise<void>;
  interrupt(sessionID: string): Promise<void>;
  /** The sessions currently running an execution, by id. */
  activeSessions(): Promise<Record<string, unknown>>;
  cancelForm(input: SessionFormCancelInput): Promise<void>;
  listMessages(input: MessageListInput): Promise<SessionMessagesResponse>;
  replyPermission(input: PermissionReplyInput): Promise<void>;
  listModels(at: At): Promise<ModelListOutput>;
  defaultModel(at: At): Promise<ModelDefaultOutput>;
  listAgents(at: At): Promise<AgentListOutput>;
  listCommands(at: At): Promise<CommandListOutput>;
  listSkills(at: At): Promise<SkillListOutput>;
  listProviders(at: At): Promise<ProviderListOutput>;
  /** How many plugins the location has activated; a cold location lists none until it is ready. */
  pluginCount(at: At): Promise<number>;
  addMcp(
    input: { server: string; config: McpServerConfig } & At,
  ): Promise<void>;
  /**
   * Opens the server's event stream. It begins with `server.connected` and ends when `signal`
   * aborts or the connection drops; it never replays what it missed.
   */
  events(signal: AbortSignal): AsyncIterable<OpenCodeEvent>;
}

/** The published OpenCode client, over the loopback server this plugin started. */
export function openCodeApi(server: OpenCodeServer): OpenCodeApi {
  const client = OpenCode.make({
    baseUrl: server.baseUrl,
    headers: {
      authorization: `Basic ${btoa(`opencode:${server.password}`)}`,
    },
  });
  return {
    version: async () => (await client.server.info()).version,
    createSession: (input) => client.session.create(input),
    getSession: (sessionID) => client.session.get({ sessionID }),
    listSessions: (input) => client.session.list(input),
    removeSession: (sessionID) => client.session.remove({ sessionID }),
    forkSession: (input) => client.session.fork(input),
    updateSession: (input) => client.session.update(input),
    switchModel: (input) => client.session.switchModel(input),
    switchAgent: (input) => client.session.switchAgent(input),
    prompt: (input) => client.session.prompt(input),
    command: (input) => client.session.command(input),
    synthetic: async (input) => {
      await client.session.synthetic(input);
    },
    compact: async (input) => {
      await client.session.compact(input);
    },
    interrupt: async (sessionID) => {
      await client.session.interrupt({ sessionID });
    },
    activeSessions: () => client.session.active(),
    cancelForm: (input) => client.session.form.cancel(input),
    listMessages: (input) => client.message.list(input),
    replyPermission: (input) => client.permission.reply(input),
    listModels: (at) => client.model.list(at),
    defaultModel: (at) => client.model.default(at),
    listAgents: (at) => client.agent.list(at),
    listCommands: (at) => client.command.list(at),
    listSkills: (at) => client.skill.list(at),
    listProviders: (at) => client.provider.list(at),
    pluginCount: async (at) => (await client.plugin.list(at)).data.length,
    addMcp: (input) => client.experimental.mcp.add(input),
    events: (signal) => client.event.subscribe({ signal }),
  };
}
