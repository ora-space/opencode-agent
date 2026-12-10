// Adapted from OpenCode's `packages/cli/src/acp/content.ts` (MIT, see NOTICE.md in src/adapter).
import { basename, fromFileUrl, toFileUrl } from "@std/path";
import { isObject, type JsonObject, stringField } from "./rpc.ts";

/** One piece of a prompt in the form OpenCode's prompt input takes. */
export type PromptPart =
  | {
    readonly type: "text";
    readonly text: string;
    /** Meant for the model only: sent as hidden context rather than as the user's words. */
    readonly synthetic?: boolean;
    /** Meant for the user only: shown in the client, never sent to the model. */
    readonly ignored?: boolean;
  }
  | {
    readonly type: "file";
    readonly url: string;
    readonly filename?: string;
    readonly mime: string;
  };

/** Thrown for a content block OpenCode could not be given. */
export class InvalidPromptError extends Error {}

/** Turns an ACP prompt's content blocks into OpenCode prompt parts, in order. */
export function promptContentToParts(
  content: readonly unknown[],
): PromptPart[] {
  return content.filter(isObject).flatMap(blockToParts);
}

/** A link the model can read as text, for a file it cannot be handed directly. */
export function linkReference(
  name: string | undefined,
  uri: string,
): PromptPart {
  return { type: "text", text: name ? `[${name}](${uri})` : uri };
}

function blockToParts(block: JsonObject): PromptPart[] {
  switch (block.type) {
    case "text": {
      const text = stringField(block, "text") ?? "";
      const audience = isObject(block.annotations) &&
          Array.isArray(block.annotations.audience)
        ? block.annotations.audience
        : undefined;
      if (audience?.length === 1 && audience[0] === "assistant") {
        return [{ type: "text", text, synthetic: true }];
      }
      if (audience?.length === 1 && audience[0] === "user") {
        return [{ type: "text", text, ignored: true }];
      }
      return [{ type: "text", text }];
    }
    case "image": {
      const mime = stringField(block, "mimeType") ?? "image/png";
      const data = stringField(block, "data");
      const uri = stringField(block, "uri");
      if (!data && !uri) {
        throw new InvalidPromptError("image content has no data or uri");
      }
      const filename = filenameFromUri(uri) ?? "image";
      if (data) {
        return [{
          type: "file",
          url: `data:${mime};base64,${data}`,
          filename,
          mime,
        }];
      }
      return [resourceLinkToPart(uri!, filename, mime)];
    }
    case "resource_link": {
      const uri = stringField(block, "uri");
      if (uri === undefined) return [];
      return [
        resourceLinkToPart(
          uri,
          stringField(block, "name"),
          stringField(block, "mimeType"),
        ),
      ];
    }
    case "resource": {
      const resource = isObject(block.resource) ? block.resource : {};
      const uri = stringField(resource, "uri") ?? "";
      const text = stringField(resource, "text");
      if (text !== undefined) return [embeddedText(uri, text)];
      const blob = stringField(resource, "blob");
      if (blob === undefined) return [];
      const mime = stringField(resource, "mimeType") ||
        "application/octet-stream";
      return [{
        type: "file",
        url: uri.startsWith("data:") ? uri : `data:${mime};base64,${blob}`,
        filename: filenameFromUri(uri) ?? "file",
        mime,
      }];
    }
    default:
      return [];
  }
}

/** Embedded file text is quoted under its path, and line, so the model knows where it came from. */
function embeddedText(uri: string, text: string): PromptPart {
  const parsed = URL.canParse(uri) ? new URL(uri) : undefined;
  if (parsed?.protocol !== "file:") {
    return { type: "text", text: `[${uri}]\n${text}` };
  }
  let path: string;
  try {
    path = fromFileUrl(parsed).replaceAll("\\", "/");
  } catch {
    return { type: "text", text: `[${uri}]\n${text}` };
  }
  const line = parsed.hash.match(/^#L(\d+)/)?.[1];
  return { type: "text", text: `[${path}${line ? `:${line}` : ""}]\n${text}` };
}

function resourceLinkToPart(
  uri: string,
  name: string | undefined,
  mime: string | undefined,
): PromptPart {
  const parsed = URL.canParse(uri) ? new URL(uri) : undefined;
  if (parsed?.protocol === "file:") {
    return {
      type: "file",
      url: parsed.href,
      filename: name || filenameFromUri(uri) || "file",
      mime: mime ?? "text/plain",
    };
  }
  if (parsed?.protocol === "zed:") {
    const pathname = parsed.searchParams.get("path");
    if (pathname) {
      return {
        type: "file",
        url: toFileUrl(pathname).href,
        filename: name || basename(pathname) || "file",
        mime: mime ?? "text/plain",
      };
    }
  }
  return linkReference(name, uri);
}

function filenameFromUri(uri: string | undefined): string | undefined {
  if (!uri || uri.startsWith("data:")) return undefined;
  if (URL.canParse(uri)) {
    const url = new URL(uri);
    const zedPath = url.protocol === "zed:"
      ? url.searchParams.get("path")
      : null;
    if (zedPath) return basename(zedPath) || undefined;
    const last = url.pathname.split("/").at(-1) ?? "";
    try {
      return decodeURIComponent(last) || undefined;
    } catch {
      return last || undefined;
    }
  }
  return basename(uri) || undefined;
}
