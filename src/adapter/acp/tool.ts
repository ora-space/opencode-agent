// Adapted from OpenCode's `packages/cli/src/acp/tool.ts` (MIT, see NOTICE.md in src/adapter).
import { isAbsolute, resolve } from "@std/path";
import type { JsonObject } from "./rpc.ts";
import { compact } from "./rpc.ts";
import { parsePatch } from "./patch.ts";

/** A tool call's input as OpenCode reports it. */
export type ToolInput = Record<string, unknown>;

/** One piece of a tool result as OpenCode reports it. */
export type ToolContentPart =
  | { readonly type: "text"; readonly text: string }
  | {
    readonly type: "file";
    readonly uri: string;
    readonly [key: string]: unknown;
  };

/** What a completed tool's diffs are rebuilt from. */
export type DiffSource = {
  readonly toolName: string;
  readonly input: ToolInput;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

/** Tools OpenCode 1.x named differently; sessions migrated from it keep those names. */
const V1_ALIASES = new Map([
  ["bash", "shell"],
  ["task", "subagent"],
  ["apply_patch", "patch"],
]);

export function canonicalName(toolName: string): string {
  const name = toolName.toLowerCase();
  return V1_ALIASES.get(name) ?? name;
}

/**
 * Maps a tool onto ACP's tool kind.
 *
 * Ora groups calls and decides liveness by kind: an `execute` call may run silently for long,
 * and an `edit` refreshes the workspace diff, so the mapping is part of the contract.
 */
export function toolKind(toolName: string): string {
  switch (canonicalName(toolName)) {
    case "shell":
      return "execute";
    case "webfetch":
      return "fetch";
    case "edit":
    case "patch":
    case "write":
      return "edit";
    case "grep":
    case "glob":
    case "context":
    case "context7_resolve_library_id":
    case "context7_get_library_docs":
      return "search";
    case "read":
      return "read";
    case "subagent":
      return "think";
    default:
      return "other";
  }
}

/** The files a tool call works on, as absolute paths. */
export function toolLocations(
  toolName: string,
  input: ToolInput,
  cwd: string,
): JsonObject[] {
  switch (canonicalName(toolName)) {
    case "shell":
      return locations(
        cwd,
        stringValue(input.workdir) ?? stringValue(input.cwd) ?? cwd,
      );
    case "read":
    case "edit":
    case "write":
      return locations(cwd, filePath(input));
    case "patch":
      return locations(
        cwd,
        ...patchHunks(input).flatMap((hunk) => [
          hunk.path,
          hunk.type === "update" ? hunk.movePath : undefined,
        ]),
      );
    case "external_directory":
      return locations(cwd, input.filepath);
    case "grep":
    case "glob":
    case "context":
    case "context7_resolve_library_id":
    case "context7_get_library_docs":
      return locations(cwd, input.path);
    default:
      return [];
  }
}

/** The `tool_call` that opens a call, before its input is known. */
export function pendingToolCall(input: {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: ToolInput;
  readonly title?: string;
  readonly cwd: string;
}): JsonObject {
  return {
    toolCallId: input.toolCallId,
    name: input.toolName,
    title: toolTitle(input.toolName, input.toolInput, input.title),
    kind: toolKind(input.toolName),
    status: "pending",
    locations: toolLocations(input.toolName, input.toolInput, input.cwd),
    rawInput: rawInput(input.toolName, input.toolInput, input.cwd),
  } as JsonObject;
}

/** The update that marks a call as running, once its input is known. */
export function runningToolUpdate(input: {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: ToolInput;
  readonly cwd: string;
}): JsonObject {
  return {
    toolCallId: input.toolCallId,
    status: "in_progress",
    kind: toolKind(input.toolName),
    title: toolTitle(input.toolName, input.toolInput),
    locations: toolLocations(input.toolName, input.toolInput, input.cwd),
    rawInput: rawInput(input.toolName, input.toolInput, input.cwd),
  } as JsonObject;
}

export function completedToolUpdate(input: {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: ToolInput;
  readonly content: ReadonlyArray<ToolContentPart>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly cwd: string;
}): JsonObject {
  const normalized = toolContent(input.content);
  const firstText = input.content.find((part) => part.type === "text");
  // A read returns a JSON envelope; Ora shows the file text, not the envelope.
  const read = canonicalName(input.toolName) === "read" &&
      firstText?.type === "text"
    ? readDisplayText(firstText.text)
    : undefined;
  const images = normalized.filter((part) => isImageContent(part));
  const primary = read === undefined
    ? normalized.filter((part) => !images.includes(part))
    : [{ type: "content", content: { type: "text", text: read } }];
  return {
    toolCallId: input.toolCallId,
    status: "completed",
    locations: toolLocations(input.toolName, input.toolInput, input.cwd),
    content: [...primary, ...images],
    rawOutput: compact({ metadata: input.metadata }),
  } as JsonObject;
}

export function failedToolUpdate(input: {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: ToolInput;
  readonly content?: ReadonlyArray<ToolContentPart>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly error: string;
  readonly cwd: string;
}): JsonObject {
  return {
    toolCallId: input.toolCallId,
    status: "failed",
    kind: toolKind(input.toolName),
    title: toolTitle(input.toolName, input.toolInput),
    locations: toolLocations(input.toolName, input.toolInput, input.cwd),
    rawInput: rawInput(input.toolName, input.toolInput, input.cwd),
    content: [
      ...toolContent(input.content ?? []),
      { type: "content", content: { type: "text", text: input.error } },
    ],
    rawOutput: compact({ metadata: input.metadata, error: input.error }),
  } as JsonObject;
}

export function filePath(input: ToolInput): string | undefined {
  // Sessions migrated from OpenCode 1.x keep their original `filePath` inputs.
  return stringValue(input.path) ?? stringValue(input.filePath);
}

export function patchHunks(input: ToolInput) {
  const patchText = stringValue(input.patchText);
  return patchText === undefined ? [] : parsePatch(patchText);
}

export function absolutePath(path: string, cwd: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path);
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * The text a read tool's JSON envelope stands for: a page of the file, or a directory listing.
 */
export function readDisplayText(text: string): string | undefined {
  if (!text.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const envelope = parsed as Record<string, unknown>;
  if (
    typeof envelope.content === "string" &&
    (envelope.type === "text-page" || envelope.encoding === "utf8")
  ) {
    return envelope.content;
  }
  if (!Array.isArray(envelope.entries)) return undefined;
  return envelope.entries.flatMap((entry): string[] => {
    if (typeof entry === "string") return [entry];
    const path = typeof entry === "object" && entry !== null
      ? (entry as Record<string, unknown>).path
      : undefined;
    return typeof path === "string" ? [path] : [];
  }).join("\n");
}

function toolContent(content: ReadonlyArray<ToolContentPart>): JsonObject[] {
  return content.flatMap((part): JsonObject[] => {
    if (part.type === "text") {
      return [{ type: "content", content: { type: "text", text: part.text } }];
    }
    const match = /^data:([^;,]+)(?:;[^,]*)*;base64,(.*)$/.exec(part.uri);
    if (!match?.[1]?.startsWith("image/") || match[2] === undefined) return [];
    return [{
      type: "content",
      content: { type: "image", mimeType: match[1], data: match[2] },
    }];
  });
}

function isImageContent(part: JsonObject): boolean {
  const content = part.content;
  return typeof content === "object" && content !== null &&
    !Array.isArray(content) && content.type === "image";
}

function toolTitle(
  toolName: string,
  input: ToolInput,
  fallback?: string,
): string {
  if (canonicalName(toolName) === "shell") {
    return stringValue(input.command) ?? stringValue(input.cmd) ?? fallback ??
      toolName;
  }
  return fallback || toolName;
}

/** A shell call always names the directory it runs in, which Ora shows next to the command. */
function rawInput(toolName: string, input: ToolInput, cwd: string): ToolInput {
  if (canonicalName(toolName) !== "shell" || input.cwd || input.workdir) {
    return input;
  }
  return { ...input, cwd };
}

function locations(cwd: string, ...values: unknown[]): JsonObject[] {
  const paths = new Set(
    values.flatMap((value) =>
      typeof value === "string" && value ? [absolutePath(value, cwd)] : []
    ),
  );
  return [...paths].map((path) => ({ path }));
}
