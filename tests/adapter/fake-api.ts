import type {
  ModelInfo,
  OpenCodeApi,
  OpenCodeEvent,
  SessionInfo,
} from "../../src/adapter/opencode2/api.ts";

/** Builds one server event; only the fields the adapter reads are filled in. */
export function event(
  type: string,
  data: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): OpenCodeEvent {
  return {
    id: `evt_${crypto.randomUUID()}`,
    created: Date.now(),
    type,
    data,
    ...extra,
  } as unknown as OpenCodeEvent;
}

export function model(
  providerID: string,
  id: string,
  name: string,
  variants: string[] = [],
): ModelInfo {
  return {
    id,
    modelID: id,
    providerID,
    name,
    enabled: true,
    variants: variants.map((variant) => ({ id: variant })),
    limit: { context: 200_000, output: 32_000 },
    capabilities: {},
    time: { released: 0 },
  } as unknown as ModelInfo;
}

export function session(
  id: string,
  directory: string,
  extra: Partial<SessionInfo> = {},
): SessionInfo {
  return {
    id,
    projectID: "prj_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_700_000_000_000, updated: 1_700_000_100_000 },
    location: { directory },
    ...extra,
  } as unknown as SessionInfo;
}

type Call = { readonly method: string; readonly input: unknown };

/**
 * An OpenCode server in memory: the catalog, sessions and event stream a test sets up.
 *
 * Every call is recorded in {@link calls}. Events reach the adapter through {@link emit}; a test
 * scripts what a prompt causes with {@link onPrompt}, and drops the stream with {@link disconnect}.
 */
export class FakeApi implements OpenCodeApi {
  readonly calls: Call[] = [];
  models: ModelInfo[] = [
    model("anthropic", "claude", "Claude", ["high", "low"]),
    model("openai", "gpt", "GPT"),
  ];
  defaultModelRef: { providerID: string; id: string } | undefined = {
    providerID: "anthropic",
    id: "claude",
  };
  agents = [
    { id: "build", name: "Build", mode: "primary", hidden: false },
    { id: "plan", name: "Plan", mode: "primary", hidden: false },
    { id: "explore", name: "Explore", mode: "subagent", hidden: false },
  ];
  commands = [{ name: "review", description: "Review changes" }];
  skills = [{ id: "pdf", name: "pdf", description: "Read PDFs" }];
  providers = [
    { id: "anthropic", name: "Anthropic" },
    { id: "openai", name: "OpenAI" },
  ];
  readonly sessions = new Map<string, SessionInfo>();
  readonly messages = new Map<string, number>();
  active: Record<string, unknown> = {};
  onPrompt: (input: { sessionID: string; id?: string }) => void = () => {};
  onInterrupt: (sessionID: string) => void = () => {};
  #nextSession = 1;
  #stream: {
    push: (event: OpenCodeEvent) => void;
    end: () => void;
  } | undefined;
  #streamReady = Promise.withResolvers<void>();

  /** Resolves once the adapter holds an open event stream. */
  connected(): Promise<void> {
    return this.#streamReady.promise;
  }

  emit(...events: OpenCodeEvent[]): void {
    for (const item of events) this.#stream?.push(item);
  }

  /** Ends the current stream; the adapter reconnects to a fresh one. */
  disconnect(): void {
    const stream = this.#stream;
    this.#stream = undefined;
    this.#streamReady = Promise.withResolvers<void>();
    stream?.end();
  }

  #record(method: string, input: unknown): void {
    this.calls.push({ method, input });
  }

  called(method: string): unknown[] {
    return this.calls.filter((call) => call.method === method).map((call) =>
      call.input
    );
  }

  version(): Promise<string> {
    return Promise.resolve("2.5.1");
  }

  createSession(input: Parameters<OpenCodeApi["createSession"]>[0]) {
    this.#record("createSession", input);
    const created = session(
      `ses_${String(this.#nextSession++).padStart(4, "0")}`,
      input.location?.directory ?? "",
      {
        metadata: input.metadata ?? undefined,
        permissions: input.permissions ?? undefined,
      } as Partial<SessionInfo>,
    );
    this.sessions.set(created.id, created);
    return Promise.resolve(created);
  }

  getSession(sessionID: string) {
    this.#record("getSession", sessionID);
    const found = this.sessions.get(sessionID);
    if (found === undefined) {
      return Promise.reject({
        _tag: "SessionNotFoundError",
        sessionID,
        message: `Session not found: ${sessionID}`,
      });
    }
    return Promise.resolve(found);
  }

  listSessions(input: Parameters<OpenCodeApi["listSessions"]>[0]) {
    this.#record("listSessions", input);
    const data = [...this.sessions.values()].filter((item) =>
      input.parentID === undefined
        ? input.directory === undefined ||
          item.location.directory === input.directory
        : item.parentID === input.parentID
    );
    return Promise.resolve({ data, cursor: {} });
  }

  removeSession(sessionID: string) {
    this.#record("removeSession", sessionID);
    this.sessions.delete(sessionID);
    return Promise.resolve();
  }

  forkSession(input: Parameters<OpenCodeApi["forkSession"]>[0]) {
    this.#record("forkSession", input);
    const source = this.sessions.get(input.sessionID)!;
    const forked = {
      ...source,
      id: `ses_${String(this.#nextSession++).padStart(4, "0")}`,
    };
    this.sessions.set(forked.id, forked);
    return Promise.resolve(forked);
  }

  updateSession(input: Parameters<OpenCodeApi["updateSession"]>[0]) {
    this.#record("updateSession", input);
    return Promise.resolve();
  }

  switchModel(input: Parameters<OpenCodeApi["switchModel"]>[0]) {
    this.#record("switchModel", input);
    return Promise.resolve();
  }

  switchAgent(input: Parameters<OpenCodeApi["switchAgent"]>[0]) {
    this.#record("switchAgent", input);
    return Promise.resolve();
  }

  prompt(input: Parameters<OpenCodeApi["prompt"]>[0]) {
    this.#record("prompt", input);
    this.messages.set(
      input.sessionID,
      (this.messages.get(input.sessionID) ?? 0) + 1,
    );
    queueMicrotask(() =>
      this.onPrompt(input as { sessionID: string; id?: string })
    );
    return Promise.resolve({ id: input.id ?? "msg_x" });
  }

  command(input: Parameters<OpenCodeApi["command"]>[0]) {
    this.#record("command", input);
    return Promise.resolve();
  }

  synthetic(input: Parameters<OpenCodeApi["synthetic"]>[0]) {
    this.#record("synthetic", input);
    return Promise.resolve();
  }

  compact(input: Parameters<OpenCodeApi["compact"]>[0]) {
    this.#record("compact", input);
    queueMicrotask(() =>
      this.onPrompt(input as { sessionID: string; id?: string })
    );
    return Promise.resolve();
  }

  interrupt(sessionID: string) {
    this.#record("interrupt", sessionID);
    queueMicrotask(() => this.onInterrupt(sessionID));
    return Promise.resolve();
  }

  activeSessions() {
    this.#record("activeSessions", undefined);
    return Promise.resolve(this.active);
  }

  cancelForm(input: Parameters<OpenCodeApi["cancelForm"]>[0]) {
    this.#record("cancelForm", input);
    return Promise.resolve();
  }

  listMessages(input: Parameters<OpenCodeApi["listMessages"]>[0]) {
    this.#record("listMessages", input);
    const count = this.messages.get(input.sessionID) ?? 0;
    return Promise.resolve(
      { data: Array.from({ length: count }, () => ({})), cursor: {} } as never,
    );
  }

  replyPermission(input: Parameters<OpenCodeApi["replyPermission"]>[0]) {
    this.#record("replyPermission", input);
    return Promise.resolve();
  }

  listModels() {
    return Promise.resolve({ data: this.models } as never);
  }

  defaultModel() {
    return Promise.resolve({ data: this.defaultModelRef } as never);
  }

  listAgents() {
    return Promise.resolve({ data: this.agents } as never);
  }

  listCommands() {
    return Promise.resolve({ data: this.commands } as never);
  }

  listSkills() {
    return Promise.resolve({ data: this.skills } as never);
  }

  listProviders() {
    return Promise.resolve({ data: this.providers } as never);
  }

  pluginCount() {
    return Promise.resolve(1);
  }

  addMcp(input: Parameters<OpenCodeApi["addMcp"]>[0]) {
    this.#record("addMcp", input);
    return Promise.resolve();
  }

  async *events(signal: AbortSignal): AsyncIterable<OpenCodeEvent> {
    const queue: OpenCodeEvent[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const end = () => {
      ended = true;
      wake?.();
    };
    signal.addEventListener("abort", end);
    this.#stream = {
      push: (item) => {
        queue.push(item);
        wake?.();
      },
      end,
    };
    yield event("server.connected", {});
    this.#streamReady.resolve();
    while (true) {
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (ended) return;
      await new Promise<void>((resolve) => wake = resolve);
      wake = undefined;
    }
  }
}
