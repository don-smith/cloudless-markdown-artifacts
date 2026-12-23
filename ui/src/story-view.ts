// Ported from mdhere@790e6b0:src/lib/components/StoryPane.svelte to plain DOM code.
/**
 * The story view: one HTML story at a time, in a nested `cloudless-content:` frame.
 *
 * `markdown-artifacts.story.open` stages the story in the Backend and opens a content view over
 * it; the frame shows the view's URL. The frame is sandboxed with scripts only, and the sandbox
 * is set before its first `src`, so the very first load is already sandboxed. The content
 * scheme also sends its own `sandbox allow-scripts` policy.
 *
 * The staged story loads the bridge (`backend/src/story-bridge.js`), which talks to this view by
 * `postMessage`. A message counts only when its `source` is the current frame's window and its
 * shape is exact; a link's destination is resolved here, against the story's path in the mapped
 * folder, never taken from the frame. On load the view sends the frame the theme palette and the
 * position to scroll to.
 *
 * Each view the Backend opened is closed when the view shows another story, closes, or is
 * disposed. Each `open` takes a generation number, so the latest one wins: a view that arrives
 * after a later `open` is closed at once. Only the caller's signal cancels an open.
 */
import {
  describePackageError,
  isAbortError,
  typedPackageClient,
  type PackageClient,
} from "@cloudless/package-ui-sdk";

import type { PackageContract } from "./contract.generated";
import {
  STORY_MESSAGE,
  isStoryFocusTreeMessage,
  validateStoryMessage,
  validateStoryPosition,
} from "./reader/story-navigation";
import type { OpenOutcome } from "./reader-view";

export type StoryOpenOptions = Readonly<{
  /** An element id to scroll to once the story loads. */
  fragment?: string;
  /** Cancels the open. A later `open` supersedes it, and closes its view when it arrives. */
  signal?: AbortSignal;
  /** Open the story already shown again, keeping its scroll position, as a refresh does. */
  preserve?: boolean;
}>;

export type StoryViewOptions = Readonly<{
  client: PackageClient;
  /** A relative link in the story was clicked: `path` is relative to the mapped folder. */
  onLink(path: string, fragment: string | undefined): void;
  /** Escape was pressed in the story. */
  onFocusTree?(): void;
  /** The story's fragment changed, through a fragment link or the address bar of history. */
  onFragment?(path: string, fragment: string | undefined): void;
}>;

export type StoryView = Readonly<{
  element: HTMLElement;
  /** Opens `path` as a story. Resolves once its frame, or the reason it cannot open, is shown. */
  open(path: string, options?: StoryOpenOptions): Promise<OpenOutcome>;
  /** Scrolls the shown story to `fragment`. */
  reveal(fragment: string): void;
  /** The story shown or being opened, or null. */
  current(): string | null;
  /** Closes the shown story's view and removes its frame. */
  close(): void;
  dispose(): void;
}>;

/** Cloudless theme tokens, as the story's `--story-*` palette variables. */
const PALETTE: ReadonlyArray<readonly [string, string]> = [
  ["--story-background", "--cloudless-color-background"],
  ["--story-surface", "--cloudless-color-panel"],
  ["--story-text", "--cloudless-color-text"],
  ["--story-muted", "--cloudless-color-text-muted"],
  ["--story-link", "--cloudless-color-accent"],
  ["--story-border", "--cloudless-color-border"],
  ["--story-accent", "--cloudless-color-accent"],
  ["--story-focus", "--cloudless-color-focus"],
  ["--story-font-body", "--cloudless-font-body"],
  ["--story-font-ui", "--cloudless-font-body"],
];

/** The palette from the theme tokens the Shell defines on this frame's document root. */
function palette(documentElement: HTMLElement): Record<string, string> {
  const computed = getComputedStyle(documentElement);
  const scheme = computed.getPropertyValue("color-scheme").trim();
  const out: Record<string, string> = { "color-scheme": /\bdark\b/.test(scheme) && !/\blight\b/.test(scheme) ? "dark" : "light" };
  for (const [name, token] of PALETTE) {
    const value = computed.getPropertyValue(token).trim();
    if (value !== "" && value.length <= 256) out[name] = value;
  }
  return out;
}

export function createStoryView(options: StoryViewOptions): StoryView {
  const client = typedPackageClient<PackageContract>(options.client);

  const element = document.createElement("section");
  element.className = "reader-view story-view";
  const toolbar = document.createElement("header");
  toolbar.className = "reader-toolbar";
  const titles = document.createElement("div");
  titles.className = "reader-titles";
  const title = document.createElement("h1");
  title.className = "reader-title";
  const pathLine = document.createElement("p");
  pathLine.className = "cloudless-help document-path";
  const status = document.createElement("p");
  status.className = "cloudless-help reader-status";
  status.setAttribute("role", "status");
  titles.append(title, pathLine, status);
  toolbar.append(titles);
  const body = document.createElement("div");
  body.className = "story-body";
  element.append(toolbar, body);

  let generation = 0;
  let disposed = false;
  let shown: string | null = null;
  let frame: HTMLIFrameElement | null = null;
  /** The Backend view behind `frame`. */
  let openView: string | undefined;
  /** The fragment and scroll position the frame last reported. */
  let lastFragment: string | null = null;
  let lastScroll = 0;
  /** Where the next load scrolls to. */
  let target: { fragment: string | null; scroll: number } = { fragment: null, scroll: 0 };

  const closeView = (view: string | undefined): void => {
    if (view === undefined) return;
    void client.request("markdown-artifacts.story.close", { view }).catch(() => undefined);
  };

  const post = (message: unknown): void => {
    frame?.contentWindow?.postMessage(message, "*");
  };

  const sendPosition = (): void => {
    post({ type: STORY_MESSAGE.position, fragment: target.fragment, scroll: target.scroll });
  };

  const removeFrame = (): void => {
    frame?.remove();
    frame = null;
    const view = openView;
    openView = undefined;
    closeView(view);
  };

  const onMessage = (event: MessageEvent): void => {
    if (shown === null || frame === null) return;
    const current = frame.contentWindow;
    if (isStoryFocusTreeMessage(event.source, current, event.data)) {
      options.onFocusTree?.();
      return;
    }
    const position = validateStoryPosition(event.source, current, event.data);
    if (position !== null) {
      lastScroll = position.scroll;
      if (position.fragment !== lastFragment) {
        lastFragment = position.fragment;
        options.onFragment?.(shown, position.fragment ?? undefined);
      }
      return;
    }
    const destination = validateStoryMessage(event.source, current, event.data, shown);
    if (destination !== null) options.onLink(destination.path, destination.fragment);
  };
  const messages = element.ownerDocument.defaultView ?? window;
  messages.addEventListener("message", onMessage);

  const failure = (error: unknown): HTMLElement => {
    const alert = document.createElement("div");
    alert.className = "story-failure";
    alert.setAttribute("role", "alert");
    const message = document.createElement("p");
    message.className = "error";
    message.textContent = "This story cannot be shown.";
    const detail = document.createElement("p");
    detail.className = "cloudless-help error";
    detail.textContent = describePackageError(error);
    alert.append(message, detail);
    return alert;
  };

  const view: StoryView = {
    element,

    async open(path, openOptions = {}) {
      if (disposed) return "superseded";
      const expected = ++generation;

      const preserve = openOptions.preserve === true && shown === path && frame !== null;
      target = {
        fragment: openOptions.fragment ?? (preserve ? lastFragment : null),
        scroll: preserve ? lastScroll : 0,
      };
      shown = path;
      const name = path.slice(path.lastIndexOf("/") + 1);
      title.textContent = name;
      pathLine.textContent = path;
      status.textContent = "Loading…";
      element.setAttribute("aria-busy", "true");
      if (!preserve) {
        removeFrame();
        body.replaceChildren();
        lastFragment = null;
        lastScroll = 0;
      }

      let opened: { view: string; url: string };
      try {
        // A later open does not cancel this request: its view is closed once it arrives.
        opened = await client.request(
          "markdown-artifacts.story.open",
          { path },
          openOptions.signal === undefined ? undefined : { signal: openOptions.signal },
        );
      } catch (error) {
        if (expected !== generation || disposed || isAbortError(error)) return "superseded";
        removeFrame();
        body.replaceChildren(failure(error));
        status.textContent = "";
        element.removeAttribute("aria-busy");
        return "failed";
      }
      if (expected !== generation || disposed) {
        closeView(opened.view);
        return "superseded";
      }

      const previous = frame;
      const previousView = openView;
      const next = document.createElement("iframe");
      // The sandbox comes first, so no load of this frame is ever unsandboxed.
      next.setAttribute("sandbox", "allow-scripts");
      next.className = "story-frame";
      next.title = name;
      next.addEventListener("load", () => {
        if (frame !== next) return;
        post({ type: STORY_MESSAGE.palette, palette: palette(element.ownerDocument.documentElement) });
        sendPosition();
      });
      next.src = opened.url;
      frame = next;
      openView = opened.view;
      lastFragment = target.fragment;
      if (previous === null) body.replaceChildren(next);
      else previous.replaceWith(next);
      closeView(previousView);
      status.textContent = "";
      element.removeAttribute("aria-busy");
      return "shown";
    },

    reveal(fragment) {
      if (frame === null) return;
      target = { fragment, scroll: 0 };
      lastFragment = fragment;
      sendPosition();
    },

    current() {
      return shown;
    },

    close() {
      generation += 1;
      shown = null;
      removeFrame();
      body.replaceChildren();
      status.textContent = "";
      element.removeAttribute("aria-busy");
    },

    dispose() {
      if (disposed) return;
      view.close();
      disposed = true;
      messages.removeEventListener("message", onMessage);
      element.remove();
    },
  };
  return view;
}
