// Adapted from OpenCode's `packages/cli/src/acp/prompt.ts` and `packages/schema/src/identifier.ts`
// (MIT, see NOTICE.md in src/adapter).
import { fromFileUrl } from "@std/path";
import { BUILTIN_COMMANDS, type Catalog } from "./catalog.ts";
import {
  linkReference,
  promptContentToParts,
  type PromptPart,
} from "./acp/content.ts";
import type { TurnStart } from "./translate.ts";

/** An ACP prompt, prepared for OpenCode. */
export type PreparedPrompt = {
  readonly start: TurnStart;
  /** What the user typed, joined across text blocks. */
  readonly text: string;
  readonly files: Array<{ readonly uri: string; readonly name?: string }>;
  /** Text meant for the model only, delivered ahead of the prompt as hidden context. */
  readonly synthetic: ReadonlyArray<string>;
  readonly slash?: { readonly name: string; readonly args: string };
  /** The workspace command a leading `/name` names, run instead of a plain prompt. */
  readonly command?: { readonly name: string };
  /** A `/skill` prompt sends its text with that Skill attached, as an `@skill` mention does. */
  readonly skills: ReadonlyArray<{ readonly id: string }>;
};

/** Checks that a local file can be read; injected so tests do not touch the disk. */
export type CanRead = (path: string) => Promise<boolean>;

const canReadFromDisk: CanRead = async (path) => {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Prepares one prompt: splits its blocks into text, files and hidden context, and recognises a
 * leading slash command.
 *
 * Throws `InvalidPromptError` for a block OpenCode could not be given.
 */
export async function preparePrompt(
  catalog: Catalog,
  content: readonly unknown[],
  canRead: CanRead = canReadFromDisk,
): Promise<PreparedPrompt> {
  const parts = await Promise.all(
    promptContentToParts(content).map((part) =>
      referenceUnreadableFile(part, canRead)
    ),
  );
  const visible = parts.filter((part) =>
    part.type !== "text" || (!part.synthetic && !part.ignored)
  );
  const text = visible.flatMap((part) =>
    part.type === "text" ? [part.text] : []
  )
    .join("\n");
  const slash = detectSlashCommand(text);
  const id = messageId();
  return {
    start: slash && BUILTIN_COMMANDS.get(slash.name)?.start === "compaction"
      ? { type: "compaction", id }
      : { type: "input", id },
    text,
    files: visible.flatMap((part) =>
      part.type === "file" ? [{ uri: part.url, name: part.filename }] : []
    ),
    synthetic: parts.flatMap((part) =>
      part.type === "text" && part.synthetic ? [part.text] : []
    ),
    slash,
    command: slash
      ? catalog.commands.find((item) => item.name === slash.name)
      : undefined,
    skills: catalog.skills.flatMap((skill) =>
      skill.id === slash?.name ? [{ id: skill.id }] : []
    ),
  };
}

const ID_CHARS =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastTimestamp = 0;
let counter = 0;

/**
 * A new OpenCode message id, in OpenCode's own ascending format.
 *
 * The turn names its input up front so it can recognise the moment OpenCode delivers it: events
 * before that belong to whatever the session was doing before this prompt.
 */
export function messageId(timestamp = Date.now()): string {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter++;
  const value = BigInt(timestamp) * 0x1000n + BigInt(counter);
  const time = Array.from(
    { length: 6 },
    (_, index) =>
      Number((value >> BigInt(40 - 8 * index)) & 0xffn).toString(16).padStart(
        2,
        "0",
      ),
  ).join("");
  const bytes = crypto.getRandomValues(new Uint8Array(14));
  return `msg_${time}${
    Array.from(bytes, (byte) => ID_CHARS[byte % 62]).join("")
  }`;
}

/** A file the server cannot read is passed as a link instead, rather than failing the prompt. */
async function referenceUnreadableFile(
  part: PromptPart,
  canRead: CanRead,
): Promise<PromptPart> {
  if (part.type !== "file" || !part.url.startsWith("file://")) return part;
  let path: string;
  try {
    path = fromFileUrl(part.url);
  } catch {
    return linkReference(part.filename, part.url);
  }
  return await canRead(path) ? part : linkReference(part.filename, part.url);
}

function detectSlashCommand(
  text: string,
): { name: string; args: string } | undefined {
  const value = text.trim();
  if (!value.startsWith("/")) return undefined;
  const [name, ...rest] = value.slice(1).split(/\s+/);
  if (!name) return undefined;
  return { name, args: rest.join(" ").trim() };
}
