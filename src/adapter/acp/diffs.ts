// Adapted from OpenCode's `packages/cli/src/acp/permission.ts` (MIT, see NOTICE.md in src/adapter).
import {
  applyPatch,
  parsePatch,
  reversePatch,
  type StructuredPatch,
  structuredPatch,
} from "diff";
import type { JsonObject } from "./rpc.ts";
import {
  absolutePath,
  canonicalName,
  type DiffSource,
  patchHunks,
  type ToolInput,
} from "./tool.ts";
import { derivePatchedText, type Hunk } from "./patch.ts";

/** An ACP `diff` tool content block. */
export type DiffContent = {
  type: "diff";
  path: string;
  oldText: string | null;
  newText: string;
};

/** Reads a file's text; injected so tests do not touch the disk. */
export type ReadText = (path: string) => Promise<string>;

export const readFromDisk: ReadText = (path) => Deno.readTextFile(path);

/** One entry of OpenCode's `metadata.files` on an edit-like tool. */
type FileDiff = { file: string; patch: string; status?: string };

/**
 * Adds a `diff` block per file a completed edit changed, so Ora can show what the call did.
 *
 * OpenCode reports each change as a unified patch against the file's old text, so the old text is
 * rebuilt by reversing that patch over what is on disk now. Anything that does not line up yields
 * no diff for that file, never an error: the diff is presentation, not the tool's result.
 */
export async function withCompletedDiffs(
  update: JsonObject,
  source: DiffSource | undefined,
  cwd: string,
  read: ReadText = readFromDisk,
): Promise<JsonObject> {
  if (source === undefined || update.sessionUpdate !== "tool_call_update") {
    return update;
  }
  // A script lists each change it made, some without a diff, and the same file more than once;
  // rebuilding them from the file on disk would show its final text for every change.
  if (canonicalName(source.toolName) === "shell") return update;
  const hunks = canonicalName(source.toolName) === "patch"
    ? patchHunks(source.input)
    : [];
  const diffs = await Promise.all(
    fileDiffs(source.metadata?.files).map((file) =>
      completedDiff(file, hunks, cwd, read).catch(() => [])
    ),
  );
  const flat = diffs.flat();
  if (flat.length === 0) return update;
  const content = Array.isArray(update.content) ? update.content : [];
  return { ...update, content: [...content, ...flat] };
}

/**
 * The diffs a permission request shows: what the asking call would change, before it runs.
 */
export async function permissionPreviews(
  toolName: string,
  input: ToolInput,
  metadata: Record<string, unknown> | undefined,
  cwd: string,
  read: ReadText = readFromDisk,
): Promise<DiffContent[]> {
  try {
    if (canonicalName(toolName) === "patch") {
      return await Promise.all(
        patchHunks(input).map((hunk) => patchPreview(hunk, cwd, read)),
      );
    }
    const previews = await Promise.all(
      fileDiffs(metadata?.files).map(async (file) => {
        const path = absolutePath(file.file, cwd);
        const oldText = file.status === "added" ? null : await read(path);
        const newText = applyPatch(oldText ?? "", file.patch);
        return newText === false ? [] : [diff(path, oldText, newText)];
      }),
    );
    return previews.flat();
  } catch {
    return [];
  }
}

async function completedDiff(
  file: FileDiff,
  hunks: Hunk[],
  cwd: string,
  read: ReadText,
): Promise<DiffContent[]> {
  const path = absolutePath(file.file, cwd);
  const newText = file.status === "deleted" ? "" : await read(path);
  if (file.status === "added") return [diff(path, null, newText)];
  const recorded = parsePatch(file.patch)[0];
  if (recorded === undefined) return [];
  const oldText = applyPatch(newText, reversePatch(recorded));
  if (oldText !== false) return [diff(path, oldText, newText)];
  // OpenCode trims indentation from the patch tool's recorded diffs, so those are rebuilt from the
  // call's own hunks, and kept only when their ranges agree with what was recorded.
  const hunk = hunks.find((item) =>
    item.type === "update" &&
    absolutePath(item.movePath ?? item.path, cwd) === path
  );
  if (
    hunk?.type !== "update" ||
    hunk.chunks.some((chunk) =>
      chunk.oldLines.length === 0 || chunk.newLines.length === 0
    )
  ) {
    return [];
  }
  const reversed = hunk.chunks.map((chunk) => ({
    ...chunk,
    oldLines: chunk.newLines,
    newLines: chunk.oldLines,
  }));
  const rebuilt = derivePatchedText(reversed, newText);
  return ranges(structuredPatch(path, path, rebuilt, newText)) ===
      ranges(recorded)
    ? [diff(path, rebuilt, newText)]
    : [];
}

async function patchPreview(
  hunk: Hunk,
  cwd: string,
  read: ReadText,
): Promise<DiffContent> {
  const path = absolutePath(hunk.path, cwd);
  if (hunk.type === "add") return diff(path, null, hunk.contents);
  const oldText = await read(path);
  if (hunk.type === "delete") return diff(path, oldText, "");
  return diff(
    hunk.movePath ? absolutePath(hunk.movePath, cwd) : path,
    oldText,
    derivePatchedText(hunk.chunks, oldText),
  );
}

function fileDiffs(value: unknown): FileDiff[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): FileDiff[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const { file, patch, status } = entry as Record<string, unknown>;
    return typeof file === "string" && typeof patch === "string"
      ? [{
        file,
        patch,
        status: typeof status === "string" ? status : undefined,
      }]
      : [];
  });
}

function ranges(patch: StructuredPatch): string {
  return patch.hunks.map((hunk) =>
    `${hunk.oldStart},${hunk.oldLines},${hunk.newStart},${hunk.newLines}`
  ).join(" ");
}

function diff(
  path: string,
  oldText: string | null,
  newText: string,
): DiffContent {
  return { type: "diff", path, oldText, newText };
}
