// Adapted from OpenCode's `packages/cli/src/acp/child.ts` (MIT, see NOTICE.md in src/adapter).
import type { JsonObject } from "./rpc.ts";

/**
 * The `_meta` key that attributes an update to a subagent's session.
 *
 * Ora reads it to group a subagent's chunks and tools under the call that delegated to it, so its
 * name and shape are part of the contract with Ora, not an OpenCode detail.
 */
export const CHILD_META_KEY = "opencode/child-session";

/** A subagent session started from this turn's session, or from another subagent of it. */
export type ChildSession = {
  readonly id: string;
  readonly parentID: string;
  readonly depth: number;
  readonly title?: string;
  /** The prompt of the root session whose turn started it. */
  readonly turnID?: string;
};

/** Rewrites one of a subagent's updates so it can travel on the root session. */
export function projectChildUpdate(
  update: JsonObject,
  child: ChildSession,
): JsonObject {
  const existing = update._meta;
  const projected: JsonObject = {
    ...update,
    _meta: {
      ...(typeof existing === "object" && existing !== null &&
          !Array.isArray(existing)
        ? existing
        : {}),
      ...childMeta(child),
    },
  };
  if (
    projected.sessionUpdate === "tool_call" ||
    projected.sessionUpdate === "tool_call_update"
  ) {
    // Two subagents can each have a call `1`; prefixing keeps their ids apart on the root.
    projected.toolCallId = childToolCallId(
      child,
      String(projected.toolCallId),
    );
    if (typeof projected.title === "string" && projected.title) {
      projected.title = prefixTitle(child, projected.title);
    }
  }
  return projected;
}

export function childMeta(child: ChildSession): JsonObject {
  return {
    [CHILD_META_KEY]: {
      id: child.id,
      parentID: child.parentID,
      depth: child.depth,
      ...(child.title ? { title: child.title } : {}),
    },
  };
}

export function childToolCallId(
  child: ChildSession | undefined,
  id: string,
): string {
  return child ? `${child.id}:${id}` : id;
}

export function prefixTitle(
  child: ChildSession | undefined,
  value: string,
): string {
  return child?.title ? `${child.title}: ${value}` : value;
}
