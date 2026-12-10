// Adapted from OpenCode's `packages/cli/src/acp/permission.ts` (MIT, see NOTICE.md in src/adapter).
import type { OpenCodeEvent } from "./opencode2/api.ts";
import { isObject, type JsonObject } from "./acp/rpc.ts";
import {
  childMeta,
  type ChildSession,
  childToolCallId,
  prefixTitle,
} from "./acp/child.ts";
import {
  absolutePath,
  canonicalName,
  filePath,
  pendingToolCall,
  stringValue,
  type ToolInput,
  toolLocations,
} from "./acp/tool.ts";
import {
  type DiffContent,
  permissionPreviews,
  readFromDisk,
  type ReadText,
} from "./acp/diffs.ts";

type PermissionEvent = Extract<OpenCodeEvent, { type: "permission.asked" }>;

/** OpenCode's answers to a permission ask. */
export type PermissionDecision = "once" | "always" | "reject";

const OPTIONS: JsonObject[] = [
  { optionId: "once", kind: "allow_once", name: "Allow once" },
  { optionId: "always", kind: "allow_always", name: "Always allow" },
  { optionId: "reject", kind: "reject_once", name: "Reject" },
];

/** Actions whose resources are paths, shown as locations when the call itself names none. */
const PATH_ACTIONS = new Set(["read", "edit", "external_directory"]);

/**
 * Builds the `session/request_permission` params for one OpenCode ask.
 *
 * The request describes the call that asked, as the tool call the client already shows when there
 * is one, with a diff preview of what an edit would change. "Always allow" is only offered when
 * OpenCode can remember the answer.
 */
export async function permissionRequest(input: {
  readonly event: PermissionEvent;
  readonly clientSessionID: string;
  readonly cwd: string;
  readonly tool?: {
    readonly id: string;
    readonly name: string;
    readonly input: ToolInput;
  };
  readonly child?: ChildSession;
  readonly read?: ReadText;
}): Promise<JsonObject> {
  const data = input.event.data;
  const toolName = input.tool?.name ?? data.action;
  const toolInput: ToolInput = input.tool?.input ??
    (isObject(data.metadata) ? data.metadata : {});
  const previews = await permissionPreviews(
    toolName,
    toolInput,
    data.metadata,
    input.cwd,
    input.read ?? readFromDisk,
  );
  const title = permissionTitle(toolName, toolInput, previews);
  const toolCall = pendingToolCall({
    toolCallId: childToolCallId(input.child, input.tool?.id ?? data.id),
    toolName,
    toolInput,
    title: title ? prefixTitle(input.child, title) : input.child?.title,
    cwd: input.cwd,
  });
  const request: JsonObject = {
    ...toolCall,
    locations: permissionLocations(toolName, toolInput, data, input.cwd),
    ...(previews.length > 0 ? { content: previews } : {}),
    ...(input.child ? { _meta: childMeta(input.child) } : {}),
  };
  // An ask that no tool raised has no tool name or input of its own to show.
  if (input.tool === undefined) {
    delete request.name;
    delete request.rawInput;
  }
  return {
    sessionId: input.clientSessionID,
    toolCall: request,
    options: data.save?.length
      ? OPTIONS
      : OPTIONS.filter((option) => option.kind !== "allow_always"),
  };
}

/** Reads the client's answer; anything but an allow, including a cancelled request, rejects. */
export function permissionDecision(result: unknown): PermissionDecision {
  if (!isObject(result) || !isObject(result.outcome)) return "reject";
  const outcome = result.outcome;
  if (outcome.outcome !== "selected") return "reject";
  return outcome.optionId === "once" || outcome.optionId === "always"
    ? outcome.optionId
    : "reject";
}

function permissionTitle(
  toolName: string,
  input: ToolInput,
  previews: ReadonlyArray<DiffContent>,
): string | undefined {
  if (previews.length > 1) return `${previews.length} files`;
  switch (canonicalName(toolName)) {
    case "external_directory":
      return stringValue(input.description) ?? stringValue(input.command) ??
        stringValue(input.parentDir);
    case "webfetch":
      return stringValue(input.url);
    case "websearch":
      return stringValue(input.query);
    case "grep":
    case "glob":
      return stringValue(input.pattern);
    case "read":
    case "edit":
    case "write":
    case "patch":
      return filePath(input) ?? previews[0]?.path;
    default:
      return undefined;
  }
}

function permissionLocations(
  toolName: string,
  input: ToolInput,
  ask: PermissionEvent["data"],
  cwd: string,
): JsonObject[] {
  const locations = toolLocations(toolName, input, cwd);
  if (locations.length > 0 || !PATH_ACTIONS.has(ask.action)) return locations;
  const paths = ask.resources.flatMap((resource) => {
    const path = resource.endsWith("/*") ? resource.slice(0, -2) : resource;
    return path && !/[*?]/.test(path) ? [absolutePath(path, cwd)] : [];
  });
  return [...new Set(paths)].map((path) => ({ path }));
}
