// Adapted from OpenCode's `packages/util/src/patch.ts` (MIT, see NOTICE.md in src/adapter).

/** One file operation of an `apply_patch` envelope. */
export type Hunk =
  | { readonly type: "add"; readonly path: string; readonly contents: string }
  | { readonly type: "delete"; readonly path: string }
  | {
    readonly type: "update";
    readonly path: string;
    readonly movePath?: string;
    readonly chunks: ReadonlyArray<UpdateChunk>;
  };

export interface UpdateChunk {
  readonly oldLines: ReadonlyArray<string>;
  readonly newLines: ReadonlyArray<string>;
  readonly changeContext?: string;
  readonly endOfFile?: boolean;
}

/**
 * Reads the file operations out of a patch tool's `patchText`.
 *
 * The adapter only needs them for presentation — which files a call touches and what they will
 * look like — so a patch it cannot read yields no hunks rather than an error: the tool itself
 * reports a malformed patch.
 */
export function parsePatch(patchText: string): Hunk[] {
  const lines = stripHeredoc(patchText.trim()).split("\n").map((line) =>
    line.endsWith("\r") ? line.slice(0, -1) : line
  );
  if (lines[0]?.trim() !== "*** Begin Patch") return [];
  const end = lines.at(-1)?.trim() === "*** End Patch" ? lines.length - 1 : -1;
  if (end <= 0) return [];
  const hunks: Hunk[] = [];
  let index = 1;
  while (index < end) {
    const header = lines[index].trim();
    if (index === 1 && header.startsWith("*** Environment ID:")) {
      index++;
      continue;
    }
    if (header.startsWith("*** Add File: ")) {
      const path = header.slice("*** Add File: ".length).trim();
      const content: string[] = [];
      index++;
      while (index < end && !isBoundary(lines[index].trim())) {
        if (!lines[index].startsWith("+")) return [];
        content.push(`${lines[index].slice(1)}\n`);
        index++;
      }
      hunks.push({ type: "add", path, contents: content.join("") });
      continue;
    }
    if (header.startsWith("*** Delete File: ")) {
      hunks.push({
        type: "delete",
        path: header.slice("*** Delete File: ".length).trim(),
      });
      index++;
      continue;
    }
    if (header.startsWith("*** Update File: ")) {
      const path = header.slice("*** Update File: ".length).trim();
      index++;
      while (lines[index]?.trimEnd() === "*** End of File") index++;
      let movePath: string | undefined;
      const move = lines[index]?.trimEnd();
      if (move?.startsWith("*** Move to: ")) {
        movePath = move.slice("*** Move to: ".length).trim() || undefined;
        index++;
      }
      const parsed = parseUpdate(lines, index, end);
      if (parsed === undefined) return [];
      hunks.push({ type: "update", path, movePath, chunks: parsed.chunks });
      index = parsed.next;
      continue;
    }
    return [];
  }
  return hunks;
}

/** Applies an update hunk's chunks to a file's text, as the patch tool would. */
export function derivePatchedText(
  chunks: ReadonlyArray<UpdateChunk>,
  original: string,
): string {
  const bom = original.startsWith("﻿");
  const lines = (bom ? original.slice(1) : original).split("\n");
  if (lines.at(-1) === "") lines.pop();
  const replacements: Array<[number, number, ReadonlyArray<string>]> = [];
  let lineIndex = 0;
  for (const chunk of chunks) {
    if (chunk.changeContext) {
      const context = seek(lines, [chunk.changeContext], lineIndex);
      if (context === -1) throw new Error("patch context not found");
      lineIndex = context + 1;
    }
    if (chunk.oldLines.length === 0) {
      replacements.push([lines.length, 0, chunk.newLines]);
      continue;
    }
    let oldLines = chunk.oldLines;
    let newLines = chunk.newLines;
    let found = seek(lines, oldLines, lineIndex, chunk.endOfFile);
    if (found === -1 && oldLines.at(-1) === "") {
      oldLines = oldLines.slice(0, -1);
      if (newLines.at(-1) === "") newLines = newLines.slice(0, -1);
      found = seek(lines, oldLines, lineIndex, chunk.endOfFile);
    }
    if (found === -1) throw new Error("patch lines not found");
    replacements.push([found, oldLines.length, newLines]);
    lineIndex = found + oldLines.length;
  }
  replacements.sort((left, right) => left[0] - right[0]);
  for (const [start, remove, insert] of replacements.reverse()) {
    lines.splice(start, remove, ...insert);
  }
  lines.push("");
  return (bom ? "﻿" : "") + lines.join("\n");
}

function parseUpdate(
  lines: ReadonlyArray<string>,
  start: number,
  end: number,
): { chunks: UpdateChunk[]; next: number } | undefined {
  const chunks: Array<
    {
      oldLines: string[];
      newLines: string[];
      changeContext?: string;
      endOfFile?: boolean;
    }
  > = [];
  let index = start;
  while (index < end) {
    const line = lines[index];
    const trimmed = line.trimEnd();
    if (trimmed === "*** End of File") {
      const last = chunks.at(-1);
      if (last) last.endOfFile = true;
      index++;
      continue;
    }
    if (isBoundary(trimmed)) break;
    if (trimmed === "@@" || trimmed.startsWith("@@ ")) {
      chunks.push({
        oldLines: [],
        newLines: [],
        changeContext: trimmed === "@@" ? undefined : trimmed.slice(3),
      });
      index++;
      continue;
    }
    if (chunks.length === 0) chunks.push({ oldLines: [], newLines: [] });
    const chunk = chunks[chunks.length - 1];
    if (line === "") {
      chunk.oldLines.push("");
      chunk.newLines.push("");
    } else if (line.startsWith(" ")) {
      chunk.oldLines.push(line.slice(1));
      chunk.newLines.push(line.slice(1));
    } else if (line.startsWith("-")) {
      chunk.oldLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      chunk.newLines.push(line.slice(1));
    } else {
      return undefined;
    }
    index++;
  }
  return chunks.length === 0 ? undefined : { chunks, next: index };
}

function isBoundary(line: string): boolean {
  return line === "*** End Patch" || line.startsWith("*** Add File: ") ||
    line.startsWith("*** Delete File: ") ||
    line.startsWith("*** Update File: ");
}

/** Finds a run of lines, retrying with looser comparisons as the patch tool does. */
function seek(
  lines: ReadonlyArray<string>,
  pattern: ReadonlyArray<string>,
  start: number,
  eof = false,
): number {
  if (pattern.length === 0) return -1;
  const compares = [
    (a: string, b: string) => a === b,
    (a: string, b: string) => a.trimEnd() === b.trimEnd(),
    (a: string, b: string) => a.trim() === b.trim(),
    (a: string, b: string) => normalize(a.trim()) === normalize(b.trim()),
  ];
  const fits = (offset: number, compare: (a: string, b: string) => boolean) =>
    pattern.every((line, index) => compare(lines[offset + index], line));
  if (eof) {
    const offset = lines.length - pattern.length;
    if (offset < start) return -1;
    return compares.some((compare) => fits(offset, compare)) ? offset : -1;
  }
  for (const compare of compares) {
    for (
      let offset = start;
      offset <= lines.length - pattern.length;
      offset++
    ) {
      if (fits(offset, compare)) return offset;
    }
  }
  return -1;
}

function normalize(value: string): string {
  return value
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/[  -   　]/g, " ");
}

function stripHeredoc(input: string): string {
  return input.match(
    /^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/,
  )?.[3] ?? input;
}
