import type { SpawnedProcess } from "../../services/opencode-client.ts";
import { logger } from "../../services/log.ts";
import { decodeLines } from "../../services/ndjson.ts";
import type { OpenCodeServer } from "./api.ts";

const log = logger("opencode-serve");
/** The server's own stderr, republished line by line under its own target. */
const serverLog = logger("opencode-serve-cli");

/**
 * Starts the CLI with the given arguments and extra environment.
 *
 * Production passes a spawn that goes through the host (`command.ts`), never `Deno.Command`, so
 * the host owns the process tree; tests pass one that runs a local binary.
 */
export type ServeSpawn = (
  args: string[],
  env: Record<string, string>,
) => SpawnedProcess | Promise<SpawnedProcess>;

/** A running `opencode serve`. */
export interface RunningServer {
  readonly server: OpenCodeServer;
  /** Settles when the process exits, whoever stopped it. */
  readonly exited: Promise<void>;
  stop(): Promise<void>;
}

/** The arguments that make the server listen on loopback only, on a port it picks. */
export const SERVE_ARGS = ["serve", "--hostname", "127.0.0.1", "--port", "0"];

const READY_LINE = /server listening on (http:\/\/127\.0\.0\.1:\d+)/;

/**
 * Starts `opencode serve` and resolves once it prints the address it listens on.
 *
 * The password is generated here and handed to the server through its environment, so the
 * loopback port, which every local process can reach, answers only to this plugin. Output is
 * drained for the whole life of the process: an unread pipe would eventually block the server.
 */
export async function startServer(
  spawn: ServeSpawn,
  readyTimeoutMs: number,
  scrub: (line: string) => string = (line) => line,
): Promise<RunningServer> {
  const password = crypto.randomUUID().replaceAll("-", "");
  const child = await spawn(SERVE_ARGS, { OPENCODE_SERVER_PASSWORD: password });
  void drainStderr(child, scrub);
  const ready = Promise.withResolvers<string>();
  void watchStdout(child, ready.resolve, scrub);
  child.exited.then(() =>
    ready.reject(new Error("opencode serve exited before it was ready"))
  );
  const timer = setTimeout(
    () =>
      ready.reject(
        new Error(`opencode serve was not ready within ${readyTimeoutMs}ms`),
      ),
    readyTimeoutMs,
  );
  try {
    const baseUrl = await ready.promise;
    log.info("opencode serve is ready", {
      context: { pid: child.pid, baseUrl },
    });
    return {
      server: { baseUrl, password },
      exited: child.exited,
      stop: async () => {
        child.kill();
        await child.exited;
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Reports the ready address once and keeps reading so the pipe never fills. */
async function watchStdout(
  child: SpawnedProcess,
  onReady: (baseUrl: string) => void,
  scrub: (line: string) => string,
): Promise<void> {
  try {
    for await (const line of decodeLines(child.stdout)) {
      const match = READY_LINE.exec(line);
      if (match !== null) onReady(match[1]);
      log.debug("opencode serve stdout", { context: { line: scrub(line) } });
    }
  } catch (error) {
    log.warn("opencode serve stdout read failed", { error });
  }
}

/** A failed provider request can be echoed with its URL or headers, so every line is scrubbed. */
async function drainStderr(
  child: SpawnedProcess,
  scrub: (line: string) => string,
): Promise<void> {
  try {
    for await (const line of decodeLines(child.stderr)) {
      if (line.length > 0) serverLog.info(scrub(line));
    }
  } catch (error) {
    log.warn("opencode serve stderr read failed", { error });
  }
}
