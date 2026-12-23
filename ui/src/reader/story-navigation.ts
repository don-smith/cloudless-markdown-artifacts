// Adapted from mdhere@790e6b0:src/lib/story/navigation.ts
//
// The story bridge (`backend/src/story-bridge.js`) runs in a content view whose URL does not
// mirror the mapped folder, so a navigation message carries only the clicked `href`: the path is
// resolved here, against the story's own path in the folder, and never taken from the frame.

/** The message types the story bridge and the reader exchange. */
export const STORY_MESSAGE = {
  navigation: "markdown-artifacts:story-navigation",
  position: "markdown-artifacts:story-position",
  focusTree: "markdown-artifacts:story-focus-tree",
  palette: "markdown-artifacts:story-palette",
} as const;

export type StoryDestination = { kind: "markdown" | "html"; path: string; fragment?: string };
export type StoryPosition = { fragment: string | null; scroll: number };

function containsControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function isRecord(data: unknown): data is Record<string, unknown> {
  return !!data && typeof data === "object" && !Array.isArray(data);
}

// Keep story resolution separate from Markdown links: Markdown-to-HTML is not supported.
export function resolveStoryLink(documentPath: string, href: string): StoryDestination | null {
  if (
    !href ||
    href.startsWith("#") ||
    href.startsWith("/") ||
    href.includes("?") ||
    href.includes("\\") ||
    /^[a-z][a-z\d+.-]*:/i.test(href)
  )
    return null;
  const hash = href.indexOf("#");
  const rawPath = hash < 0 ? href : href.slice(0, hash);
  if (!rawPath) return null;
  const parts = documentPath.split("/").slice(0, -1);
  for (const raw of rawPath.split("/")) {
    if (/%(?:2f|5c|00)/i.test(raw)) return null;
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment === ".." && raw === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (segment === "." && raw === ".") {
      continue;
    } else if (!segment || segment === "." || segment === ".." || /[\\/]/.test(segment) || containsControl(segment))
      return null;
    else parts.push(segment);
  }
  const path = parts.join("/");
  const kind = /\.html$/i.test(path) ? "html" : /\.(?:md|markdown)$/i.test(path) ? "markdown" : null;
  if (!kind) return null;
  let fragment: string | undefined;
  if (hash >= 0 && href.slice(hash + 1)) {
    try {
      fragment = decodeURIComponent(href.slice(hash + 1));
    } catch {
      return null;
    }
    if (containsControl(fragment)) return null;
  }
  return { kind, path, ...(fragment === undefined ? {} : { fragment }) };
}

export function isStoryFocusTreeMessage(
  source: MessageEventSource | null,
  currentFrame: Window | null,
  data: unknown,
): boolean {
  return (
    !!currentFrame &&
    source === currentFrame &&
    isRecord(data) &&
    Object.keys(data).length === 1 &&
    data.type === STORY_MESSAGE.focusTree
  );
}

/**
 * The destination of a navigation message from the current frame, resolved against
 * `documentPath`, the story's path in the mapped folder. `null` for any other source, any other
 * shape, or a link that does not resolve to an HTML or Markdown file inside the folder.
 */
export function validateStoryMessage(
  source: MessageEventSource | null,
  currentFrame: Window | null,
  data: unknown,
  documentPath: string,
): StoryDestination | null {
  if (!currentFrame || source !== currentFrame || !isRecord(data)) return null;
  if (
    Object.keys(data).sort().join(",") !== "href,type" ||
    data.type !== STORY_MESSAGE.navigation ||
    typeof data.href !== "string"
  )
    return null;
  return resolveStoryLink(documentPath, data.href);
}

/** A position report from the current frame, or `null`. */
export function validateStoryPosition(
  source: MessageEventSource | null,
  currentFrame: Window | null,
  data: unknown,
): StoryPosition | null {
  if (!currentFrame || source !== currentFrame || !isRecord(data)) return null;
  if (
    Object.keys(data).sort().join(",") !== "fragment,scroll,type" ||
    data.type !== STORY_MESSAGE.position ||
    !(data.fragment === null || (typeof data.fragment === "string" && !containsControl(data.fragment))) ||
    typeof data.scroll !== "number" ||
    !Number.isFinite(data.scroll) ||
    data.scroll < 0
  )
    return null;
  return { fragment: data.fragment as string | null, scroll: data.scroll };
}
