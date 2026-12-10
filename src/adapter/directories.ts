// Adapted from OpenCode's `packages/cli/src/acp/directories.ts` (MIT, see NOTICE.md in src/adapter).
import { isAbsolute, join, resolve } from "@std/path";
import type {
  OpenCodeApi,
  PermissionRule,
  SessionInfo,
} from "./opencode2/api.ts";
import { RequestError } from "./acp/rpc.ts";

/** Session metadata key under which the directories this adapter granted are remembered. */
const KEY = "opencode.acp.additionalDirectories";

/** Follows symlinks where it can; a directory that cannot be read keeps its given spelling. */
export type RealPath = (path: string) => string;

const realPathOnDisk: RealPath = (path) => {
  try {
    return Deno.realPathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Checks that `cwd` is absolute. */
export function parseCwd(cwd: unknown): string {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) {
    throw RequestError.invalidParams(`cwd must be an absolute path: ${cwd}`, {
      field: "cwd",
    });
  }
  return cwd;
}

/**
 * Reads a request's `additionalDirectories`: absolute, without wildcards, deduplicated, and without
 * the session's own directory. Permission resources treat `*` and `?` as wildcards.
 */
export function parseDirectories(cwd: string, value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw RequestError.invalidParams("additionalDirectories must be an array", {
      field: "additionalDirectories",
    });
  }
  const invalid = value.find((directory) =>
    typeof directory !== "string" || !isAbsolute(directory) ||
    /[*?]/.test(directory)
  );
  if (invalid !== undefined) {
    throw RequestError.invalidParams(
      `invalid additional directory: ${invalid}`,
      { field: "additionalDirectories" },
    );
  }
  const root = resolve(cwd);
  return [
    ...new Set((value as string[]).map((directory) => resolve(directory))),
  ]
    .filter((directory) => directory !== root);
}

/** The permissions and metadata a new session is created with to reach `directories`. */
export function grant(
  directories: readonly string[],
  realPath: RealPath = realPathOnDisk,
): { permissions?: PermissionRule[]; metadata?: Record<string, string[]> } {
  if (directories.length === 0) return {};
  return {
    permissions: rules(directories, realPath),
    metadata: { [KEY]: [...directories] },
  };
}

/** The directories this adapter granted a session, read back from its metadata. */
export function listDirectories(
  session: Pick<SessionInfo, "metadata">,
): string[] {
  const stored = (session.metadata as Record<string, unknown> | undefined)
    ?.[KEY];
  return Array.isArray(stored)
    ? stored.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * Replaces the directories an existing session may reach with `directories`.
 *
 * The rules this adapter granted earlier are swapped out; the session's other rules stay, after
 * the new ones, so they keep precedence for the same paths.
 */
export async function activate(
  api: OpenCodeApi,
  session: SessionInfo,
  directories: readonly string[],
  realPath: RealPath = realPathOnDisk,
): Promise<void> {
  const previous = listDirectories(session);
  const owned = rules(previous, realPath).map(ruleKey);
  const current = (session.permissions ?? []) as PermissionRule[];
  const permissions = [
    ...rules(directories, realPath),
    ...current.filter((rule) => !owned.includes(ruleKey(rule))),
  ];
  const metadata = {
    ...Object.fromEntries(
      Object.entries(session.metadata ?? {}).filter(([name]) => name !== KEY),
    ),
    ...(directories.length > 0 ? { [KEY]: [...directories] } : {}),
  };
  const permissionsChanged = JSON.stringify(permissions.map(ruleKey)) !==
    JSON.stringify(current.map(ruleKey));
  const metadataChanged = JSON.stringify(previous) !==
    JSON.stringify(directories);
  if (!permissionsChanged && !metadataChanged) return;
  await api.updateSession({
    sessionID: session.id,
    ...(permissionsChanged ? { permissions } : {}),
    ...(metadataChanged ? { metadata } : {}),
  });
}

/** Tools compare the written path without following symlinks, so both spellings of a root are granted. */
function rules(
  directories: readonly string[],
  realPath: RealPath,
): PermissionRule[] {
  return [
    ...new Set(
      directories.flatMap((directory) => [directory, realPath(directory)]),
    ),
  ].map((directory) => ({
    action: "external_directory",
    resource: join(directory, "*"),
    effect: "allow",
  }));
}

function ruleKey(rule: PermissionRule): string {
  return `${rule.action}\u0000${rule.resource}\u0000${rule.effect}`;
}
